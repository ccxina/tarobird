//! Main process only. The OS publishes a single replaceable GPU surface and
//! wakes JS once, even if its event loop is late. No pixels cross Node IPC.
use napi::{
    bindgen_prelude::Buffer,
    threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
    Status,
};
use napi_derive::napi;
use std::sync::{Arc, Mutex};

#[cfg(target_os = "macos")]
#[path = "surface_macos.rs"]
mod os;
#[cfg(target_os = "windows")]
#[path = "surface_windows.rs"]
mod os;

#[napi(object)]
pub struct ScreenSurfaceOptions {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub display_id: u32,
    pub x: i32,
    pub y: i32,
    // Accepted only by the window-only lab build.
    pub window_id: Option<f64>,
    pub monitor_key: Option<String>,
}

#[cfg(all(target_os = "windows", not(feature = "screen-lab")))]
#[napi]
pub fn screen_surface_monitor(x: i32, y: i32, width: i32, height: i32) -> Option<String> {
    use crate::screen_windows::{capture_monitor, Rect};
    capture_monitor(Rect { x, y, width, height }).map(|(_, key)| key)
}

type Wake = ThreadsafeFunction<(), (), (), Status, false, true>;
struct Inbox {
    wake: Wake,
    pending: Mutex<Option<Result<os::Frame, ()>>>,
}

impl Inbox {
    fn put(&self, next: Result<os::Frame, ()>) {
        let Ok(mut pending) = self.pending.lock() else {
            return;
        };
        if matches!(*pending, Some(Err(_))) {
            return;
        }
        let notify = pending.is_none();
        *pending = Some(next);
        drop(pending);
        if notify {
            self.wake.call((), ThreadsafeFunctionCallMode::NonBlocking);
        }
    }
}

#[napi]
pub struct ScreenSurfaceSource {
    stream: Option<os::Stream>,
    inbox: Arc<Inbox>,
}

fn unavailable() -> napi::Error {
    napi::Error::from_reason("screen_surface_unavailable")
}

#[napi]
impl ScreenSurfaceSource {
    #[napi(constructor)]
    pub fn new(options: ScreenSurfaceOptions, wake: Wake) -> napi::Result<Self> {
        if !(1..=120).contains(&options.fps)
            || options.width < 2
            || options.height < 2
            || options.width.max(options.height) > 3072
            || options.width * options.height > 3072 * 1920
            || (options.width | options.height) & 1 != 0
        {
            return Err(unavailable());
        }
        #[cfg(not(feature = "screen-lab"))]
        if options.window_id.is_some() {
            return Err(unavailable());
        }
        let inbox = Arc::new(Inbox {
            wake,
            pending: Mutex::new(None),
        });
        let stream = os::start(options, inbox.clone()).map_err(|_| unavailable())?;
        Ok(Self {
            stream: Some(stream),
            inbox,
        })
    }

    #[napi]
    pub fn take(&self) -> napi::Result<Option<ScreenSurface>> {
        if self.stream.is_none() {
            return Ok(None);
        }
        let mut slot = self.inbox.pending.lock().map_err(|_| unavailable())?;
        match slot.take() {
            Some(Ok(frame)) => Ok(Some(ScreenSurface(Some(frame)))),
            Some(Err(())) => Err(unavailable()),
            None => Ok(None),
        }
    }

    #[napi]
    pub fn stop(&mut self) {
        self.stream.take();
        if let Ok(mut pending) = self.inbox.pending.lock() {
            pending.take();
        }
    }
}

// Only JS main sees this handle. Electron may outlive the capture session;
// the allReferencesReleased callback owns this lease until the GPU is done.
#[napi]
pub struct ScreenSurface(Option<os::Frame>);

#[napi]
impl ScreenSurface {
    #[napi(getter)]
    pub fn handle(&self) -> napi::Result<Buffer> {
        let frame = self.0.as_ref().ok_or_else(unavailable)?;
        Ok(Buffer::from(frame.handle().to_ne_bytes().to_vec()))
    }

    #[napi(getter)]
    pub fn timestamp(&self) -> napi::Result<f64> {
        Ok(self.0.as_ref().ok_or_else(unavailable)?.timestamp as f64)
    }

    #[napi]
    pub fn release(&mut self) {
        self.0.take();
    }
}

#[cfg(feature = "screen-lab")]
#[napi]
pub fn screen_window_lab() -> bool {
    true
}
