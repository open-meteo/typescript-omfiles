//! Allocation for the JS malloc/free interface. Keep the layout in an
//! aligned prefix so callers need only the pointer when freeing a buffer.

use std::alloc::{alloc, dealloc, Layout};
use std::ptr::null_mut;

const ALIGN: usize = 16;

#[no_mangle]
pub extern "C" fn malloc(size: usize) -> *mut u8 {
    let Some(layout) = size
        .max(1)
        .checked_add(ALIGN)
        .and_then(|n| Layout::from_size_align(n, ALIGN).ok())
    else {
        return null_mut();
    };
    // SAFETY: layout is nonempty and the prefix fits an aligned usize.
    unsafe {
        let base = alloc(layout);
        if base.is_null() {
            return null_mut();
        }
        base.cast::<usize>().write(layout.size());
        base.add(ALIGN)
    }
}

/// # Safety
/// Pass null or a live pointer returned by malloc, with its prefix intact.
#[no_mangle]
pub unsafe extern "C" fn free(ptr: *mut u8) {
    if !ptr.is_null() {
        // SAFETY: the caller guarantees the original allocation and prefix.
        unsafe {
            let base = ptr.sub(ALIGN);
            let size = base.cast::<usize>().read();
            dealloc(base, Layout::from_size_align_unchecked(size, ALIGN));
        }
    }
}
