//! One owned operation per async read. The host may copy bytes between calls,
//! but must never retain a buffer pointer after advancing the operation.
#![deny(unsafe_op_in_unsafe_fn)]

use om_file_format_core::{
    array::{IoLimits, ReadPlan, ReadStep, ReadTraversal, Scratch},
    format::{FileRange, VariableView},
    OmError_t::{self as Error, ERROR_INVALID_PARAMETER},
};
use std::{
    alloc::{alloc, Layout},
    mem,
    ops::Range,
    ptr,
};

type Result<T> = std::result::Result<T, Error>;

// Both handle types must report allocation failure without trapping WASM.
fn handle<T>(value: T) -> *mut T {
    let layout = Layout::new::<T>();
    assert_ne!(layout.size(), 0);
    // SAFETY: the layout is nonempty and the value is initialized before
    // handing ownership to the matching close function.
    unsafe {
        let ptr = alloc(layout).cast::<T>();
        if !ptr.is_null() {
            ptr.write(value);
        }
        ptr
    }
}

#[derive(Default)]
pub struct Variable {
    bytes: Vec<u8>,
    fields: [u64; 2],
    ranges: Vec<Range<u64>>,
}

#[no_mangle]
pub extern "C" fn variable_new() -> *mut Variable {
    handle(Variable::default())
}

// A new variable receives the trailer (root only), then the record. After
// validation the record stays in place until variable_close.
#[no_mangle]
pub extern "C" fn variable_buffer(variable: &mut Variable, size: usize) -> *mut u8 {
    let bytes = &mut variable.bytes;
    if bytes
        .try_reserve_exact(size.saturating_sub(bytes.len()))
        .is_err()
    {
        return ptr::null_mut();
    }
    bytes.resize(size, 0);
    bytes.as_mut_ptr()
}

#[no_mangle]
pub extern "C" fn variable_trailer(variable: &mut Variable) -> *const u64 {
    let Ok(root) = FileRange::from_trailer(&variable.bytes) else {
        return ptr::null();
    };
    variable.fields = [root.offset, root.size];
    variable.fields.as_ptr()
}

// Return aligned scratch for synchronous metadata getters.
#[no_mangle]
pub extern "C" fn variable_validate(variable: &mut Variable) -> isize {
    let Ok(view) = VariableView::parse(&variable.bytes) else {
        return -1;
    };
    let rank = view.dimensions().len();
    if variable.ranges.try_reserve_exact(rank).is_err() {
        return 0;
    }
    variable.ranges.resize(rank, 0..0);
    variable.fields.as_mut_ptr() as isize
}

// JS supplies validated safe integers. The core checks the resulting ranges
// when read_open synchronously copies the selection into its owned plan.
#[no_mangle]
pub extern "C" fn variable_range(variable: &mut Variable, axis: usize, start: f64, end: f64) {
    if let Some(range) = variable.ranges.get_mut(axis) {
        *range = start as u64..end as u64;
    }
}

/// # Safety
/// Consume a live variable_new handle exactly once.
#[no_mangle]
pub unsafe extern "C" fn variable_close(variable: *mut Variable) {
    // SAFETY: handle allocated and initialized a Variable with the global allocator.
    unsafe { drop(Box::from_raw(variable)) };
}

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
        ranges: &[Range<u64>],
        limits: IoLimits,
        prefetch: bool,
    ) -> Result<Self> {
        let plan = ReadPlan::contiguous(view, ranges, limits)?;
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
#[no_mangle]
pub extern "C" fn read_open(variable: &Variable, max: u64, merge: u64, prefetch: bool) -> isize {
    match VariableView::parse(&variable.bytes)
        .and_then(|view| Read::new(view, &variable.ranges, IoLimits { max, merge }, prefetch))
    {
        Ok(read) => handle(read) as isize,
        Err(error) => -(error as isize),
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
