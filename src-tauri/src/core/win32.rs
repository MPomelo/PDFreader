use std::ptr::null_mut;
use windows::Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED};
use windows_sys::Win32::{
    Foundation::RPC_E_CHANGED_MODE,
    System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE},
    UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL},
};

/// WinRT 多线程套间 RAII 守卫（供 OCR 与 WIC 图片解码共用）。
pub struct WinRtScope;

impl WinRtScope {
    pub fn start() -> windows::core::Result<Self> {
        unsafe {
            RoInitialize(RO_INIT_MULTITHREADED)?;
        }
        Ok(Self)
    }
}

impl Drop for WinRtScope {
    fn drop(&mut self) {
        unsafe {
            RoUninitialize();
        }
    }
}

/// 调用 Windows 默认浏览器打开已校验的外链 URL。
pub fn open_browser(url: &str) -> Result<(), String> {
    let wide: Vec<u16> = url.encode_utf16().chain(Some(0)).collect();
    let result = unsafe {
        let initialized = CoInitializeEx(
            std::ptr::null(),
            (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32,
        );
        if initialized < 0 && initialized != RPC_E_CHANGED_MODE {
            return Err("无法打开系统浏览器。".into());
        }
        let result = ShellExecuteW(
            null_mut(),
            windows_sys::core::w!("open"),
            wide.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            SW_SHOWNORMAL,
        );
        if initialized >= 0 {
            CoUninitialize();
        }
        result
    };
    if result as usize <= 32 {
        return Err("无法打开系统浏览器。".into());
    }
    Ok(())
}
