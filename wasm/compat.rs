//! Allocation for callers of the legacy pointer-based JavaScript API.
#![deny(unsafe_op_in_unsafe_fn)]

extern crate om_file_format_core;

use std::alloc::{alloc_zeroed, dealloc, Layout};
use std::ptr;

// Preserve malloc alignment while storing the layout needed by Rust's deallocator.
const HEADER: usize = 16;

#[no_mangle]
pub extern "C" fn malloc(size: usize) -> *mut u8 {
    let Ok(layout) = Layout::from_size_align(size.max(1).saturating_add(HEADER), HEADER) else {
        return ptr::null_mut();
    };
    // SAFETY: the nonempty allocation includes a private, aligned length prefix.
    unsafe {
        let base = alloc_zeroed(layout);
        if base.is_null() {
            return base;
        }
        base.cast::<usize>().write(layout.size());
        base.add(HEADER)
    }
}

/// # Safety
/// Pass null or a live pointer returned by malloc in this instance exactly once.
#[no_mangle]
pub unsafe extern "C" fn free(data: *mut u8) {
    if !data.is_null() {
        // SAFETY: malloc stored the original allocation size before the user bytes.
        unsafe {
            let base = data.sub(HEADER);
            let size = base.cast::<usize>().read();
            dealloc(base, Layout::from_size_align_unchecked(size, HEADER));
        }
    }
}
