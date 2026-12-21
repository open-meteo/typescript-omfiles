//! One owned operation per async read. The host may copy bytes between calls,
//! but must never retain a buffer pointer after advancing the operation.
#![deny(unsafe_op_in_unsafe_fn)]

mod compat;

use om_file_format_core::{
    array::{Element, IoLimits, ReadBatch, ReadPlan, Scratch},
    format::{
        header_type, DataType, Error, FileRange, HeaderType::OM_HEADER_LEGACY, OwnedVariable,
        VariableView, LEGACY_HEADER_SIZE, TRAILER_SIZE,
    },
};
use std::{
    alloc::{alloc, Layout},
    cell::Cell,
    future::{poll_fn, Future},
    mem,
    ops::Range,
    pin::Pin,
    ptr,
    rc::Rc,
    task::{Context, Poll, Waker},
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
    record: Option<OwnedVariable>,
    location: [u64; 2],
    ranges: Vec<Range<u64>>,
}

impl Variable {
    // Only successfully validated handles reach the metadata and read APIs.
    fn view(&self) -> VariableView<'_> {
        self.record.as_ref().expect("uninitialized variable").view()
    }

    fn location(&mut self, range: FileRange) -> *const u64 {
        self.location = [range.offset, range.size];
        self.location.as_ptr()
    }
}

#[no_mangle]
pub extern "C" fn trailer_size() -> usize {
    TRAILER_SIZE
}

#[no_mangle]
pub extern "C" fn legacy_header_size() -> usize {
    LEGACY_HEADER_SIZE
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
    variable.location(root)
}

// 1 on success, 0 on allocation failure, negative on invalid input.
#[no_mangle]
pub extern "C" fn variable_validate(variable: &mut Variable, legacy: bool) -> i32 {
    let bytes = mem::take(&mut variable.bytes);
    if legacy && header_type(&bytes) != OM_HEADER_LEGACY {
        return -2;
    }
    let Ok(record) = OwnedVariable::try_from(bytes) else {
        return -1;
    };
    let rank = record.view().dimensions().len();
    if variable.ranges.try_reserve_exact(rank).is_err() {
        return 0;
    }
    variable.ranges.resize(rank, 0..0);
    variable.record = Some(record);
    1
}

#[no_mangle]
pub extern "C" fn variable_type(variable: &Variable) -> u32 {
    variable.view().data_type() as u32
}

#[no_mangle]
pub extern "C" fn variable_compression(variable: &Variable) -> u32 {
    variable.view().compression() as u32
}

#[no_mangle]
pub extern "C" fn variable_scale(variable: &Variable) -> f32 {
    variable.view().scale_factor()
}

#[no_mangle]
pub extern "C" fn variable_offset(variable: &Variable) -> f32 {
    variable.view().add_offset()
}

#[no_mangle]
pub extern "C" fn variable_rank(variable: &Variable) -> usize {
    variable.ranges.len()
}

#[no_mangle]
pub extern "C" fn variable_axis(variable: &Variable, index: usize, chunks: bool) -> f64 {
    let view = variable.view();
    let axes = if chunks {
        view.chunks()
    } else {
        view.dimensions()
    };
    axes.get(index).unwrap_or_default() as f64
}

#[no_mangle]
pub extern "C" fn variable_children(variable: &Variable) -> usize {
    variable.view().child_offsets().len()
}

#[no_mangle]
pub extern "C" fn variable_child(variable: &mut Variable, index: usize) -> *const u64 {
    match variable.view().child(index) {
        Some(range) => variable.location(range),
        None => ptr::null(),
    }
}

#[no_mangle]
pub extern "C" fn variable_name(variable: &Variable) -> *const u8 {
    variable.view().name().as_ptr()
}

#[no_mangle]
pub extern "C" fn variable_name_length(variable: &Variable) -> usize {
    variable.view().name().len()
}

#[no_mangle]
pub extern "C" fn variable_scalar(variable: &Variable) -> *const u8 {
    variable
        .view()
        .scalar()
        .map_or(ptr::null(), |value| value.as_ptr())
}

#[no_mangle]
pub extern "C" fn variable_scalar_length(variable: &Variable) -> usize {
    variable.view().scalar().map_or(0, |value| value.len())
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

// Keep the traversal shared across numeric types. Only decoding and exposing
// the completed typed array depend on the element type.
trait Output {
    fn decode(&mut self, batch: ReadBatch<'_>, data: &[u8], scratch: &mut Scratch) -> Result<()>;
    fn buffer(&mut self) -> (*mut u8, usize);
}

impl<T: Element> Output for Vec<T> {
    fn decode(&mut self, batch: ReadBatch<'_>, data: &[u8], scratch: &mut Scratch) -> Result<()> {
        batch.decode(data, self, scratch)
    }

    fn buffer(&mut self) -> (*mut u8, usize) {
        (self.as_mut_ptr().cast(), size_of_val(self.as_slice()))
    }
}

fn allocate_output(kind: DataType, len: usize) -> Result<Box<dyn Output>> {
    use DataType::*;
    match kind {
        DATA_TYPE_INT8_ARRAY => output::<i8>(len),
        DATA_TYPE_UINT8_ARRAY => output::<u8>(len),
        DATA_TYPE_INT16_ARRAY => output::<i16>(len),
        DATA_TYPE_UINT16_ARRAY => output::<u16>(len),
        DATA_TYPE_INT32_ARRAY => output::<i32>(len),
        DATA_TYPE_UINT32_ARRAY => output::<u32>(len),
        DATA_TYPE_INT64_ARRAY => output::<i64>(len),
        DATA_TYPE_UINT64_ARRAY => output::<u64>(len),
        DATA_TYPE_FLOAT_ARRAY => output::<f32>(len),
        DATA_TYPE_DOUBLE_ARRAY => output::<f64>(len),
        _ => Err(Error::ERROR_INVALID_DATA_TYPE),
    }
}

fn output<T: Element + Default + 'static>(len: usize) -> Result<Box<dyn Output>> {
    let mut values = Box::new(Vec::new());
    values
        .try_reserve_exact(len)
        .map_err(|_| Error::ERROR_INVALID_PARAMETER)?;
    values.resize(len, T::default());
    Ok(values)
}

// Each poll publishes one request. JS fills the buffer before the next poll,
// or drops the entire operation (including its borrowed iterators) on abort.
#[derive(Clone, Copy, Default)]
struct Request {
    offset: u64,
    len: usize,
    buffer: *mut u8,
    payload: bool,
}

type Destination = Option<Box<dyn Output>>;

pub struct Read {
    request: Rc<Cell<Request>>,
    operation: Pin<Box<dyn Future<Output = Result<Destination>>>>,
    output: Destination,
}

async fn fetch(
    request: &Cell<Request>,
    range: Range<u64>,
    payload: bool,
    input: Option<&mut Vec<u8>>,
) -> Result<()> {
    let len =
        usize::try_from(range.end - range.start).map_err(|_| Error::ERROR_INVALID_PARAMETER)?;
    let buffer = if let Some(input) = input {
        input
            .try_reserve(len.saturating_sub(input.len()))
            .map_err(|_| Error::ERROR_INVALID_PARAMETER)?;
        input.resize(len, 0);
        input.as_mut_ptr()
    } else {
        ptr::null_mut()
    };
    if len != 0 {
        request.set(Request {
            offset: range.start,
            len,
            buffer,
            payload,
        });
        // The host resumes us explicitly with read_next after supplying the bytes.
        let mut sent = false;
        poll_fn(|_| {
            if mem::replace(&mut sent, true) {
                Poll::Ready(())
            } else {
                Poll::Pending
            }
        })
        .await;
    }
    Ok(())
}

impl Read {
    fn new(
        view: VariableView<'_>,
        ranges: &[Range<u64>],
        limits: IoLimits,
        prefetch: bool,
    ) -> Result<Self> {
        let plan = ReadPlan::contiguous(view, ranges, limits)?;
        let mut output = if prefetch {
            None
        } else {
            Some(allocate_output(view.data_type(), plan.output_len())?)
        };
        let mut scratch = Scratch::new(if prefetch { 0 } else { plan.buffer_size() })?;
        let request = Rc::new(Cell::new(Request::default()));
        let io = Rc::clone(&request);
        let operation = Box::pin(async move {
            let mut index = Vec::new();
            let mut data = Vec::new();
            for window in plan.index_reads() {
                fetch(&io, window.bytes(), false, Some(&mut index)).await?;
                for batch in window.batches(&index)? {
                    let batch = batch?;
                    fetch(&io, batch.bytes(), true, (!prefetch).then_some(&mut data)).await?;
                    if let Some(out) = &mut output {
                        out.decode(batch, &data, &mut scratch)?;
                    }
                }
            }
            Ok(output)
        });
        Ok(Self {
            request,
            operation,
            output: None,
        })
    }
}

/// Positive handles fit below the module's 2 GiB limit. Zero signals a
/// failed handle allocation and negative values preserve the core error.
#[no_mangle]
pub extern "C" fn read_open(variable: &Variable, max: u64, merge: u64, prefetch: bool) -> isize {
    match Read::new(
        variable.view(),
        &variable.ranges,
        IoLimits { max, merge },
        prefetch,
    ) {
        Ok(read) => handle(read) as isize,
        Err(error) => -(error as isize),
    }
}

// First call starts the traversal. Later calls consume the preceding request.
// Negative values indicate completion (-1) or a terminal error (<= -2).
#[no_mangle]
pub extern "C" fn read_next(read: &mut Read) -> f64 {
    let mut cx = Context::from_waker(Waker::noop());
    match read.operation.as_mut().poll(&mut cx) {
        Poll::Pending => read.request.get().offset as f64,
        Poll::Ready(Err(error)) => -2. - error as i32 as f64,
        Poll::Ready(Ok(mut output)) => {
            let mut result = Request::default();
            if let Some(out) = &mut output {
                (result.buffer, result.len) = out.buffer();
            }
            read.output = output;
            read.request.set(result);
            -1.
        }
    }
}

#[no_mangle]
pub extern "C" fn read_length(read: &Read) -> usize {
    read.request.get().len
}

#[no_mangle]
pub extern "C" fn read_is_payload(read: &Read) -> bool {
    read.request.get().payload
}

// Null indicates a prefetch request. Only a completed contiguous read exposes output.
#[no_mangle]
pub extern "C" fn read_buffer(read: &mut Read) -> *mut u8 {
    read.request.get().buffer
}

/// # Safety
/// Consume a live handle returned by read_open exactly once.
#[no_mangle]
pub unsafe extern "C" fn read_close(handle: *mut Read) {
    // SAFETY: read_open uses the global allocator and the layout of Read.
    unsafe { drop(Box::from_raw(handle)) };
}
