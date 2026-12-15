//! Windows Graphics Capture on a dedicated MTA thread. WGC's buffers belong
//! to its frame pool, so copy on GPU into a small reusable set of shareable
//! D3D11 textures. Never map those textures into CPU memory.
use super::{Arc, Inbox, ScreenSurfaceOptions};
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{sync_channel, Receiver, SyncSender},
    },
    thread,
};
use windows::{
    core::{factory, Interface, Result},
    Foundation::{TimeSpan, TypedEventHandler},
    Graphics::{
        Capture::{Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession},
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
    },
    Win32::{
        Foundation::E_FAIL,
        Graphics::{
            Direct3D::D3D_DRIVER_TYPE_HARDWARE, Direct3D11::ID3D11Texture2D, Dxgi::IDXGIDevice,
        },
        System::WinRT::{
            Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess},
            Graphics::Capture::IGraphicsCaptureItemInterop,
            RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED,
        },
    },
};

pub use crate::surface_d3d11::Frame;
use crate::surface_d3d11::Graphics;

pub struct Stream {
    stopped: Arc<AtomicBool>,
    wake: SyncSender<()>,
}
impl Drop for Stream {
    fn drop(&mut self) {
        self.stopped.store(true, Ordering::Release);
        let _ = self.wake.try_send(());
    }
}

pub(super) fn start(
    opts: ScreenSurfaceOptions,
    inbox: Arc<Inbox>,
) -> std::result::Result<Stream, ()> {
    let (wake, rx) = sync_channel(1);
    let stopped = Arc::new(AtomicBool::new(false));
    let stream = Stream {
        stopped: stopped.clone(),
        wake: wake.clone(),
    };
    thread::Builder::new()
        .name("screen-wgc".into())
        .spawn(move || {
            if unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.is_err() {
                inbox.put(Err(()));
                return;
            }
            let result = run(opts, &inbox, wake, rx, &stopped);
            if result.is_err() && !stopped.load(Ordering::Acquire) {
                inbox.put(Err(()));
            }
            unsafe { RoUninitialize() };
        })
        .map_err(|_| ())?;
    Ok(stream)
}

fn item(opts: &ScreenSurfaceOptions) -> Result<GraphicsCaptureItem> {
    let interop: IGraphicsCaptureItemInterop = factory::<GraphicsCaptureItem, _>()?;
    #[cfg(feature = "screen-lab")]
    {
        use windows::Win32::{Foundation::HWND, UI::WindowsAndMessaging::GetWindowThreadProcessId};
        let window = HWND(opts.window_id.ok_or(E_FAIL)? as usize as _);
        let mut pid = 0;
        unsafe {
            GetWindowThreadProcessId(window, Some(&mut pid));
        }
        if pid != std::process::id() {
            return Err(E_FAIL.into());
        }
        unsafe { interop.CreateForWindow(window) }
    }
    #[cfg(not(feature = "screen-lab"))]
    {
        use crate::screen_windows::{capture_monitor, Rect};
        let rect = Rect {
            x: opts.x,
            y: opts.y,
            width: opts.width as i32,
            height: opts.height as i32,
        };
        let expected = opts.monitor_key.as_ref().ok_or(E_FAIL)?;
        let resolve = || {
            capture_monitor(rect)
                .filter(|(_, key)| key == expected)
                .map(|(monitor, _)| monitor)
                .ok_or(E_FAIL)
        };
        let monitor = resolve()?;
        let item: GraphicsCaptureItem = unsafe { interop.CreateForMonitor(monitor)? };
        // Recheck after WGC binds the item, before any frame can be acquired.
        if resolve()? != monitor {
            return Err(E_FAIL.into());
        }
        Ok(item)
    }
}

fn run(
    opts: ScreenSurfaceOptions,
    inbox: &Inbox,
    wake: SyncSender<()>,
    rx: Receiver<()>,
    stopped: &AtomicBool,
) -> Result<()> {
    if !GraphicsCaptureSession::IsSupported()? {
        return Err(E_FAIL.into());
    }
    let item = item(&opts)?;
    let size = item.Size()?;
    if size.Width != opts.width as i32 || size.Height != opts.height as i32 {
        return Err(E_FAIL.into());
    }
    let mut gpu = unsafe { Graphics::open(D3D_DRIVER_TYPE_HARDWARE)? };
    let device: IDirect3DDevice =
        unsafe { CreateDirect3D11DeviceFromDXGIDevice(&gpu.device.cast::<IDXGIDevice>()?)? }
            .cast()?;
    let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
        &device,
        DirectXPixelFormat::B8G8R8A8UIntNormalized,
        2,
        size,
    )?;
    let session = pool.CreateCaptureSession(&item)?;
    let closed = Arc::new(AtomicBool::new(false));
    let lost = closed.clone();
    let signal = wake.clone();
    item.Closed(&TypedEventHandler::new(move |_, _| {
        lost.store(true, Ordering::Release);
        let _ = signal.try_send(());
        Ok(())
    }))?;
    pool.FrameArrived(&TypedEventHandler::new(move |_, _| {
        let _ = wake.try_send(());
        Ok(())
    }))?;
    let result = (|| -> Result<()> {
        if stopped.load(Ordering::Acquire) {
            return Ok(());
        }
        session.SetIsCursorCaptureEnabled(!cfg!(feature = "screen-lab"))?;
        let _ = session.SetMinUpdateInterval(TimeSpan {
            Duration: 10_000_000 / i64::from(opts.fps),
        });
        session.StartCapture()?;
        while rx.recv().is_ok() && !stopped.load(Ordering::Acquire) {
            if closed.load(Ordering::Acquire) {
                return Err(E_FAIL.into());
            }
            // Notifications coalesce. Drain both slots, keeping just the newest.
            let mut frame = match pool.TryGetNextFrame() {
                Ok(f) => f,
                Err(e) if e.code().is_ok() => continue,
                Err(e) => return Err(e),
            };
            if let Ok(latest) = pool.TryGetNextFrame() {
                frame.Close()?;
                frame = latest;
            }
            if frame.ContentSize()? != size {
                return Err(E_FAIL.into());
            }
            let access: IDirect3DDxgiInterfaceAccess = frame.Surface()?.cast()?;
            let src = unsafe { access.GetInterface::<ID3D11Texture2D>()? };
            let pts = frame.SystemRelativeTime()?.Duration / 10;
            let next = unsafe {
                gpu.copy(
                    src,
                    opts.width,
                    opts.height,
                    pts.try_into().map_err(|_| E_FAIL)?,
                )?
            };
            frame.Close()?;
            if !stopped.load(Ordering::Acquire) {
                inbox.put(Ok(next));
            }
        }
        Ok(())
    })();
    let _ = session.Close();
    let _ = pool.Close();
    result
}
