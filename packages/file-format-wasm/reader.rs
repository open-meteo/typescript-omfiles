//! One owned operation per async read. The host may copy bytes between calls,
//! but must never retain a buffer pointer after advancing the operation.
#![deny(unsafe_op_in_unsafe_fn)]

use om_file_format_core::{
    array::{IoLimits, ReadPlan, ReadStep, ReadTraversal, Scratch},
    format::VariableView,
    OmError_t::{self as Error, ERROR_INVALID_PARAMETER},
};
use std::{
    alloc::{alloc, Layout},
    mem, ptr, slice,
};

type Result<T> = std::result::Result<T, Error>;

pub struct Read {
    cursor: ReadTraversal,
    scratch: Scratch,
    input: Vec<u8>,
    output: Vec<u64>,
    output_bytes: usize,
    prefetch: bool,
    buffer: *mut u8,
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
            prefetch,
            buffer: ptr::null_mut(),
            len: 0,
        })
    }

    fn consume(&mut self) -> Result<()> {
        match self.cursor.current().ok_or(ERROR_INVALID_PARAMETER)? {
            ReadStep::Index(_) => self.cursor.supply_index(mem::take(&mut self.input)),
            ReadStep::Data(batch) => {
                if !self.prefetch {
                    batch.decode_untyped(
                        &self.input,
                        self.output.spare_capacity_mut(),
                        &mut self.scratch,
                    )?;
                }
                self.cursor.advance()
            }
        }
    }

    fn next(&mut self) -> Result<f64> {
        if self.len != 0 {
            self.consume()?;
        }
        loop {
            let (range, fetch) = match self.cursor.current() {
                None => {
                    self.buffer = self.output.as_mut_ptr().cast();
                    self.len = self.output_bytes;
                    return Ok(-1.0);
                }
                Some(ReadStep::Index(range)) => (range, true),
                Some(ReadStep::Data(batch)) => (batch.bytes(), !self.prefetch),
            };
            self.len =
                usize::try_from(range.end - range.start).map_err(|_| ERROR_INVALID_PARAMETER)?;
            if fetch {
                self.input
                    .try_reserve(self.len.saturating_sub(self.input.len()))
                    .map_err(|_| ERROR_INVALID_PARAMETER)?;
                self.input.resize(self.len, 0);
                self.buffer = self.input.as_mut_ptr();
            } else {
                self.buffer = ptr::null_mut();
            }
            if self.len != 0 {
                return Ok(range.start as f64);
            }
            self.consume()?;
        }
    }
}

/// Positive handles fit below the module's 2 GiB limit. Zero signals a
/// failed handle allocation and negative values preserve the core error.
///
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
) -> isize {
    // SAFETY: the caller supplies both live, aligned spans for this call.
    let (metadata, selection) = unsafe {
        (
            slice::from_raw_parts(meta, size),
            slice::from_raw_parts(pairs, rank),
        )
    };
    let read = match VariableView::parse(metadata)
        .and_then(|view| Read::new(view, selection, IoLimits { max, merge }, prefetch))
    {
        Ok(read) => read,
        Err(error) => return -(error as isize),
    };
    // Use fallible allocation for the handle as well as the buffers.
    // SAFETY: Read has nonzero size. Initialize the allocation before
    // passing ownership to the host, which releases it via read_close.
    unsafe {
        let handle = alloc(Layout::new::<Read>()).cast::<Read>();
        if !handle.is_null() {
            handle.write(read);
        }
        handle as isize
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
pub extern "C" fn read_buffer(read: &Read) -> *mut u8 {
    read.buffer
}

/// # Safety
/// Consume a live handle returned by read_open exactly once.
#[no_mangle]
pub unsafe extern "C" fn read_close(handle: *mut Read) {
    // SAFETY: read_open uses the global allocator and the layout of Read.
    unsafe { drop(Box::from_raw(handle)) };
}
