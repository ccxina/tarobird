use super::{Arc, Inbox, ScreenSurfaceOptions};
use std::ffi::c_void;

unsafe extern "C" {
    fn tb_surface_start(
        display: u32,
        window: u32,
        width: u32,
        height: u32,
        fps: u32,
        inbox: *const c_void,
        publish: unsafe extern "C" fn(*const c_void, usize, usize, u64),
        done: unsafe extern "C" fn(*const c_void),
    ) -> usize;
    fn tb_surface_stop(stream: usize);
    fn CVPixelBufferRelease(pixel: *mut c_void);
}

pub struct Stream(usize);
impl Drop for Stream {
    fn drop(&mut self) {
        unsafe { tb_surface_stop(self.0) };
    }
}

pub struct Frame {
    buffer: usize,
    surface: usize,
    pub timestamp: u64,
}
impl Frame {
    pub fn handle(&self) -> usize {
        self.surface
    }
}
impl Drop for Frame {
    fn drop(&mut self) {
        unsafe { CVPixelBufferRelease(self.buffer as *mut _) };
    }
}

// The capture delegate keeps one strong reference until all sample callbacks
// have returned. A non-null pixel buffer transfers one retain to Frame.
unsafe extern "C" fn publish(inbox: *const c_void, buffer: usize, surface: usize, timestamp: u64) {
    unsafe { &*inbox.cast::<Inbox>() }.put(if buffer == 0 {
        Err(())
    } else {
        Ok(Frame {
            buffer,
            surface,
            timestamp,
        })
    });
}
unsafe extern "C" fn done(inbox: *const c_void) {
    drop(unsafe { Arc::from_raw(inbox.cast::<Inbox>()) });
}

pub(super) fn start(opts: ScreenSurfaceOptions, inbox: Arc<Inbox>) -> Result<Stream, ()> {
    #[cfg(feature = "screen-lab")]
    let window = opts
        .window_id
        .filter(|id| *id >= 1.0 && *id <= u32::MAX as f64)
        .ok_or(())? as u32;
    #[cfg(not(feature = "screen-lab"))]
    let window = 0;
    let ctx = Arc::into_raw(inbox).cast();
    let stream = unsafe {
        tb_surface_start(
            opts.display_id,
            window,
            opts.width,
            opts.height,
            opts.fps,
            ctx,
            publish,
            done,
        )
    };
    if stream == 0 {
        unsafe { done(ctx) };
        return Err(());
    }
    Ok(Stream(stream))
}
