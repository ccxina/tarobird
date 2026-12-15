//! BGRA surface handoff shared by the WGC producer and a synthetic WARP test.
use std::sync::Arc;
use windows::{
    core::{Interface, Result, PCWSTR},
    Win32::{
        Foundation::{CloseHandle, E_FAIL, HANDLE, WAIT_OBJECT_0},
        Graphics::{
            Direct3D::D3D_DRIVER_TYPE,
            Direct3D11::*,
            Dxgi::{
                Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC},
                IDXGIResource1, DXGI_SHARED_RESOURCE_READ, DXGI_SHARED_RESOURCE_WRITE,
            },
        },
        System::Threading::{CreateEventW, WaitForSingleObject},
    },
};

struct OwnedHandle(usize);
impl OwnedHandle {
    fn get(&self) -> HANDLE {
        HANDLE(self.0 as _)
    }
}
impl Drop for OwnedHandle {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.get());
        }
    }
}

struct Texture {
    texture: ID3D11Texture2D,
    handle: OwnedHandle,
}
pub struct Frame {
    texture: Arc<Texture>,
    pub timestamp: u64,
}
impl Frame {
    pub fn handle(&self) -> usize {
        self.texture.handle.0
    }
}

// BGRA imports in Electron use unkeyed NT handles. The producer waits for
// CopyResource to finish on this worker before publishing. Reuse requires
// allReferencesReleased, including all references in Chromium's GPU process.
pub struct Graphics {
    pub device: ID3D11Device,
    context: ID3D11DeviceContext4,
    fence: ID3D11Fence,
    event: OwnedHandle,
    serial: u64,
    textures: Vec<Arc<Texture>>,
}
impl Graphics {
    pub unsafe fn open(driver: D3D_DRIVER_TYPE) -> Result<Self> {
        let (mut device, mut context) = (None, None);
        D3D11CreateDevice(
            None,
            driver,
            Default::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            Some(&mut context),
        )?;
        let device = device.ok_or(E_FAIL)?;
        let context = context.ok_or(E_FAIL)?.cast()?;
        let mut fence = None;
        device
            .cast::<ID3D11Device5>()?
            .CreateFence(0, D3D11_FENCE_FLAG_NONE, &mut fence)?;
        let event = OwnedHandle(CreateEventW(None, false, false, PCWSTR::null())?.0 as usize);
        Ok(Self {
            device,
            context,
            fence: fence.ok_or(E_FAIL)?,
            event,
            serial: 0,
            textures: Vec::new(),
        })
    }

    pub unsafe fn copy(
        &mut self,
        src: ID3D11Texture2D,
        width: u32,
        height: u32,
        timestamp: u64,
    ) -> Result<Frame> {
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        src.GetDesc(&mut desc);
        if desc.Width != width
            || desc.Height != height
            || desc.Format != DXGI_FORMAT_B8G8R8A8_UNORM
            || desc.SampleDesc.Count != 1
            || desc.ArraySize != 1
            || desc.MipLevels != 1
        {
            return Err(E_FAIL.into());
        }
        let texture = if let Some(reusable) =
            self.textures.iter().find(|t| Arc::strong_count(t) == 1)
        {
            reusable.clone()
        } else {
            if self.textures.len() >= 5 {
                return Err(E_FAIL.into());
            }
            let mut texture = None;
            self.device.CreateTexture2D(
                &D3D11_TEXTURE2D_DESC {
                    Width: width,
                    Height: height,
                    Format: desc.Format,
                    ArraySize: 1,
                    MipLevels: 1,
                    SampleDesc: DXGI_SAMPLE_DESC {
                        Count: 1,
                        Quality: 0,
                    },
                    Usage: D3D11_USAGE_DEFAULT,
                    BindFlags: (D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET).0 as u32,
                    MiscFlags: (D3D11_RESOURCE_MISC_SHARED_NTHANDLE | D3D11_RESOURCE_MISC_SHARED).0
                        as u32,
                    CPUAccessFlags: 0,
                },
                None,
                Some(&mut texture),
            )?;
            let texture = texture.ok_or(E_FAIL)?;
            let handle = texture.cast::<IDXGIResource1>()?.CreateSharedHandle(
                None,
                (DXGI_SHARED_RESOURCE_READ | DXGI_SHARED_RESOURCE_WRITE).0,
                PCWSTR::null(),
            )?;
            let entry = Arc::new(Texture {
                texture,
                handle: OwnedHandle(handle.0 as usize),
            });
            self.textures.push(entry.clone());
            entry
        };
        self.context.CopyResource(&texture.texture, &src);
        self.serial += 1;
        self.context.Signal(&self.fence, self.serial)?;
        self.context.Flush();
        self.fence
            .SetEventOnCompletion(self.serial, self.event.get())?;
        if WaitForSingleObject(self.event.get(), 250) != WAIT_OBJECT_0 {
            return Err(E_FAIL.into());
        }
        Ok(Frame { texture, timestamp })
    }
}

// WARP lets a headless Windows runner check actual DXGI handle semantics
// without a monitor, capture permission, input or a hardware encoder.
#[cfg(test)]
#[test]
fn share_synthetic_bgra() -> Result<()> {
    use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_WARP;
    unsafe {
        for (width, height) in [(2560, 1440), (3072, 1920)] {
            let mut producer = Graphics::open(D3D_DRIVER_TYPE_WARP)?;
            let consumer = Graphics::open(D3D_DRIVER_TYPE_WARP)?;
            let mut src = None;
            let desc = D3D11_TEXTURE2D_DESC {
                Width: width,
                Height: height,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                ArraySize: 1,
                MipLevels: 1,
                SampleDesc: DXGI_SAMPLE_DESC {
                    Count: 1,
                    Quality: 0,
                },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: D3D11_BIND_RENDER_TARGET.0 as u32,
                ..Default::default()
            };
            producer
                .device
                .CreateTexture2D(&desc, None, Some(&mut src))?;
            let src = src.unwrap();
            let mut view = None;
            producer
                .device
                .CreateRenderTargetView(&src, None, Some(&mut view))?;
            producer
                .context
                .ClearRenderTargetView(&view.unwrap(), &[1., 0., 0., 1.]);
            let first = producer.copy(src.clone(), width, height, 1)?;
            let handle = first.handle();
            let imported: ID3D11Texture2D = consumer
                .device
                .cast::<ID3D11Device1>()?
                .OpenSharedResource1(HANDLE(handle as _))?;
            let second = producer.copy(src.clone(), width, height, 2)?;
            assert_ne!(second.handle(), handle);
            let mut staging = None;
            consumer.device.CreateTexture2D(
                &D3D11_TEXTURE2D_DESC {
                    Usage: D3D11_USAGE_STAGING,
                    BindFlags: 0,
                    CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                    ..desc
                },
                None,
                Some(&mut staging),
            )?;
            let staging = staging.unwrap();
            consumer.context.CopyResource(&staging, &imported);
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            consumer
                .context
                .Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
            let pixel = mapped.pData.cast::<[u8; 4]>().read();
            consumer.context.Unmap(&staging, 0);
            assert_eq!(pixel, [0, 0, 255, 255]);
            drop(imported);
            drop(first);
            let third = producer.copy(src, width, height, 3)?;
            assert_eq!((third.handle(), third.timestamp), (handle, 3));
        }
    }
    Ok(())
}
