//! One owned operation per async read. The host may copy bytes between calls,
//! but must never retain a buffer pointer after advancing the operation.
#![deny(unsafe_op_in_unsafe_fn)]

use om_file_format_core::{
    array::{Element, IoLimits, ReadBatch, ReadPlan, ReadStep, ReadTraversal, Scratch},
    format::VariableView,
    OmDataType_t::*,
    OmError_t::{self as Error, ERROR_INVALID_PARAMETER},
};
use std::{
    alloc::{alloc, Layout},
    mem::{self, MaybeUninit},
    ptr, slice,
};

type Result<T> = std::result::Result<T, Error>;

type Decode = fn(ReadBatch<'_>, &[u8], &mut Vec<u64>, &mut Scratch) -> Result<()>;

pub struct Read {
    cursor: ReadTraversal,
    scratch: Scratch,
    input: Vec<u8>,
    output: Vec<u64>,
    output_bytes: usize,
    decode: Option<Decode>,
    started: bool,
    len: usize,
}

impl Read {
    fn new(
        view: VariableView<'_>,
        selection: &[[u64; 2]],
        limits: IoLimits,
        prefetch: bool,
    ) -> Result<Self> {
        let mut ranges = Vec::new();
        ranges
            .try_reserve_exact(selection.len())
            .map_err(|_| ERROR_INVALID_PARAMETER)?;
        ranges.extend(selection.iter().map(|&[start, end]| start..end));
        let plan = ReadPlan::contiguous(view, &ranges, limits)?;
        let decode: Option<Decode> = if prefetch {
            None
        } else {
            Some(match view.data_type() {
                DATA_TYPE_INT8_ARRAY => decode_as::<i8>,
                DATA_TYPE_UINT8_ARRAY => decode_as::<u8>,
                DATA_TYPE_INT16_ARRAY => decode_as::<i16>,
                DATA_TYPE_UINT16_ARRAY => decode_as::<u16>,
                DATA_TYPE_INT32_ARRAY => decode_as::<i32>,
                DATA_TYPE_UINT32_ARRAY => decode_as::<u32>,
                DATA_TYPE_INT64_ARRAY => decode_as::<i64>,
                DATA_TYPE_UINT64_ARRAY => decode_as::<u64>,
                DATA_TYPE_FLOAT_ARRAY => decode_as::<f32>,
                DATA_TYPE_DOUBLE_ARRAY => decode_as::<f64>,
                _ => return Err(Error::ERROR_INVALID_DATA_TYPE),
            })
        };

        let mut output = Vec::new();
        let output_bytes = if prefetch { 0 } else { plan.output_bytes() };
        output
            .try_reserve_exact(output_bytes.div_ceil(8))
            .map_err(|_| ERROR_INVALID_PARAMETER)?;
        Ok(Self {
            output_bytes,
            scratch: Scratch::new(if prefetch { 0 } else { plan.buffer_size() })?,
            cursor: plan.into_traversal(),
            input: Vec::new(),
            output,
            decode,
            started: false,
            len: 0,
        })
    }

    fn consume(&mut self) -> Result<()> {
        match self.cursor.current().ok_or(ERROR_INVALID_PARAMETER)? {
            ReadStep::Index(_) => self.cursor.supply_index(mem::take(&mut self.input)),
            ReadStep::Data(batch) => {
                if let Some(decode) = self.decode {
                    decode(batch, &self.input, &mut self.output, &mut self.scratch)?;
                }
                self.cursor.advance()
            }
        }
    }

    fn next(&mut self) -> Result<f64> {
        if self.started {
            self.consume()?;
        }
        self.started = true;
        loop {
            let (range, fetch) = match self.cursor.current() {
                None => {
                    self.len = self.output_bytes;
                    return Ok(-1.0);
                }
                Some(ReadStep::Index(range)) => (range, true),
                Some(ReadStep::Data(batch)) => (batch.bytes(), self.decode.is_some()),
            };
            self.len =
                usize::try_from(range.end - range.start).map_err(|_| ERROR_INVALID_PARAMETER)?;
            if fetch {
                self.input
                    .try_reserve(self.len.saturating_sub(self.input.len()))
                    .map_err(|_| ERROR_INVALID_PARAMETER)?;
                self.input.resize(self.len, 0);
            }
            if self.len != 0 {
                return Ok(range.start as f64);
            }
            self.consume()?;
        }
    }
}

fn decode_as<T: Element>(
    batch: ReadBatch<'_>,
    input: &[u8],
    output: &mut Vec<u64>,
    scratch: &mut Scratch,
) -> Result<()> {
    // SAFETY: u64 storage is aligned for every sealed primitive element.
    // The view covers only whole elements and does not assume initialization.
    let (_, dst, _) = unsafe { output.spare_capacity_mut().align_to_mut::<MaybeUninit<T>>() };
    batch.decode_uninit(input, dst, scratch)
}

/// # Safety
/// Pass valid metadata bytes and rank aligned pairs of u64 bounds. Both
/// spans are borrowed only until this function returns.
#[no_mangle]
pub unsafe extern "C" fn read_open(
    meta: *const u8,
    size: usize,
    pairs: *const [u64; 2],
    rank: usize,
    max: u64,
    merge: u64,
    prefetch: bool,
) -> *mut Read {
    // SAFETY: the caller supplies both live, aligned spans for this call.
    let (metadata, selection) = unsafe {
        (
            slice::from_raw_parts(meta, size),
            slice::from_raw_parts(pairs, rank),
        )
    };
    let Ok(view) = VariableView::parse(metadata) else {
        return ptr::null_mut();
    };
    let Ok(read) = Read::new(view, selection, IoLimits { max, merge }, prefetch) else {
        return ptr::null_mut();
    };
    // Use fallible allocation for the handle as well as the buffers.
    // SAFETY: Read has nonzero size. Initialize the allocation before
    // passing ownership to the host, which releases it via read_close.
    unsafe {
        let handle = alloc(Layout::new::<Read>()).cast::<Read>();
        if !handle.is_null() {
            handle.write(read);
        }
        handle
    }
}

// First call starts the traversal. Later calls consume the preceding request.
// Negative values indicate completion (-1) or a terminal error (<= -2).
#[no_mangle]
pub extern "C" fn read_next(read: &mut Read) -> f64 {
    read.next().unwrap_or_else(|e| -2.0 - e as i32 as f64)
}

#[no_mangle]
pub extern "C" fn read_length(read: &Read) -> usize {
    read.len
}

// Null indicates a prefetch request. Only a completed contiguous read exposes output.
#[no_mangle]
pub extern "C" fn read_buffer(read: &mut Read) -> *mut u8 {
    match read.cursor.current() {
        None => read.output.as_mut_ptr().cast(),
        Some(ReadStep::Data(_)) if read.decode.is_none() => ptr::null_mut(),
        _ => read.input.as_mut_ptr(),
    }
}

/// # Safety
/// Consume a live handle returned by read_open exactly once.
#[no_mangle]
pub unsafe extern "C" fn read_close(handle: *mut Read) {
    // SAFETY: read_open uses the global allocator and the layout of Read.
    unsafe { drop(Box::from_raw(handle)) };
}
