//! Read the WindowServer cursor without capturing screen pixels.
use objc2::encode::{Encoding, RefEncode};
use objc2::rc::{autoreleasepool, Retained};
use objc2::runtime::{AnyClass, AnyObject, Bool, MessageReceiver};
use objc2::{msg_send, sel, MainThreadMarker};
use objc2_foundation::{NSPoint, NSRect, NSSize};
use std::ffi::c_void;
use std::ptr::{null, null_mut};
use std::sync::OnceLock;

#[link(name = "AppKit", kind = "framework")]
unsafe extern "C" {}

#[repr(C)]
struct CGImage {
    _opaque: [u8; 0],
}

// CGImageRef is encoded as a pointer to the opaque CGImage struct.
unsafe impl RefEncode for CGImage {
    const ENCODING_REF: Encoding = Encoding::Pointer(&Encoding::Struct("CGImage", &[]));
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    fn CGImageGetWidth(image: *const CGImage) -> usize;
    fn CGImageGetHeight(image: *const CGImage) -> usize;
    fn CGColorSpaceCreateDeviceRGB() -> *mut c_void;
    fn CGColorSpaceRelease(space: *mut c_void);
    fn CGBitmapContextCreate(
        data: *mut c_void,
        width: usize,
        height: usize,
        bits_per_component: usize,
        bytes_per_row: usize,
        space: *mut c_void,
        bitmap_info: u32,
    ) -> *mut c_void;
    fn CGContextDrawImage(context: *mut c_void, rect: NSRect, image: *const CGImage);
    fn CGContextRelease(context: *mut c_void);
}

#[derive(PartialEq)]
struct CursorImage {
    hotspot: NSPoint,
    size: NSSize,
    pixels: Vec<u8>,
}

fn cursor_image(cursor: &AnyObject) -> Option<CursorImage> {
    let hotspot: NSPoint = unsafe { msg_send![cursor, hotSpot] };
    let image: Option<Retained<AnyObject>> = unsafe { msg_send![cursor, image] };
    let image = image?;
    let bitmap: *const CGImage = unsafe {
        msg_send![&image, CGImageForProposedRect: null_mut::<NSRect>(), context: null::<AnyObject>(), hints: null::<AnyObject>()]
    };
    if bitmap.is_null() {
        return None;
    }
    let width = unsafe { CGImageGetWidth(bitmap) };
    let height = unsafe { CGImageGetHeight(bitmap) };
    if !(1..=256).contains(&width) || !(1..=256).contains(&height) {
        return None;
    }

    // Render both representations into the same pixel format so metadata and
    // NSImage identity are irrelevant. Include dimensions and the hotspot.
    let mut pixels = vec![0u8; width * height * 4];
    let color_space = unsafe { CGColorSpaceCreateDeviceRGB() };
    if color_space.is_null() {
        return None;
    }
    const PREMULTIPLIED_LAST: u32 = 1;
    let context = unsafe {
        CGBitmapContextCreate(
            pixels.as_mut_ptr().cast(),
            width,
            height,
            8,
            width * 4,
            color_space,
            PREMULTIPLIED_LAST,
        )
    };
    unsafe { CGColorSpaceRelease(color_space) };
    if context.is_null() {
        return None;
    }
    let rect = NSRect::new(NSPoint::ZERO, NSSize::new(width as f64, height as f64));
    unsafe {
        CGContextDrawImage(context, rect, bitmap);
        CGContextRelease(context);
    }
    Some(CursorImage {
        hotspot,
        size: rect.size,
        pixels,
    })
}

fn standard_cursors(class: &AnyClass) -> Vec<(CursorImage, &'static str)> {
    let mut standard = Vec::new();
    for (selector, shape) in [
        (sel!(arrowCursor), "default"),
        (sel!(IBeamCursor), "text"),
        (sel!(IBeamCursorForVerticalLayout), "text"),
        (sel!(pointingHandCursor), "pointer"),
        (sel!(crosshairCursor), "crosshair"),
        (sel!(openHandCursor), "grab"),
        (sel!(closedHandCursor), "grabbing"),
        (sel!(operationNotAllowedCursor), "not-allowed"),
        (sel!(resizeLeftCursor), "ew-resize"),
        (sel!(resizeRightCursor), "ew-resize"),
        (sel!(resizeLeftRightCursor), "ew-resize"),
        (sel!(resizeUpCursor), "ns-resize"),
        (sel!(resizeDownCursor), "ns-resize"),
        (sel!(resizeUpDownCursor), "ns-resize"),
        (sel!(columnResizeCursor), "ew-resize"),
        (sel!(rowResizeCursor), "ns-resize"),
    ] {
        let supported: Bool = unsafe { msg_send![class, respondsToSelector: selector] };
        if supported.as_bool() {
            let cursor: *mut AnyObject = unsafe { class.send_message(selector, ()) };
            if let Some(image) = unsafe { cursor.as_ref() }.and_then(cursor_image) {
                standard.push((image, shape));
            }
        }
    }
    let supports_frame_resize: Bool = unsafe {
        msg_send![class, respondsToSelector: sel!(frameResizeCursorFromPosition:inDirections:)]
    };
    if supports_frame_resize.as_bool() {
        // NSCursorFrameResizePosition and NSCursorFrameResizeDirections in NSCursor.h.
        const TOP: usize = 1 << 0;
        const LEFT: usize = 1 << 1;
        const BOTTOM: usize = 1 << 2;
        const RIGHT: usize = 1 << 3;
        const ALL_DIRECTIONS: usize = (1 << 0) | (1 << 1);
        for (position, shape) in [
            (LEFT, "ew-resize"),
            (RIGHT, "ew-resize"),
            (TOP, "ns-resize"),
            (BOTTOM, "ns-resize"),
            (TOP | LEFT, "nwse-resize"),
            (BOTTOM | RIGHT, "nwse-resize"),
            (TOP | RIGHT, "nesw-resize"),
            (BOTTOM | LEFT, "nesw-resize"),
        ] {
            let cursor: Option<Retained<AnyObject>> = unsafe {
                msg_send![class, frameResizeCursorFromPosition: position, inDirections: ALL_DIRECTIONS]
            };
            if let Some(image) = cursor.as_deref().and_then(cursor_image) {
                standard.push((image, shape));
            }
        }
    }
    standard
}

pub fn cursor_shape() -> &'static str {
    if MainThreadMarker::new().is_none() {
        return "unknown";
    }
    autoreleasepool(|_| {
        let class = objc2::class!(NSCursor);
        // AppKit exposes the displayed cursor across applications through
        // currentSystemCursor. The application-local currentCursor can be stale.
        let current: Option<Retained<AnyObject>> = unsafe { msg_send![class, currentSystemCursor] };
        let Some(image) = current.as_deref().and_then(cursor_image) else {
            return "unknown";
        };
        static STANDARD: OnceLock<Vec<(CursorImage, &'static str)>> = OnceLock::new();
        STANDARD
            .get_or_init(|| standard_cursors(class))
            .iter()
            .find(|(known, _)| *known == image)
            .map_or("unknown", |(_, shape)| shape)
    })
}
