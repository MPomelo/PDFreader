// ---------- Windows GDI+ WMF / EMF -> PNG 矢量图光栅化 ----------

#[cfg(target_os = "windows")]
pub(super) mod gdiplus_convert {
    use std::ffi::c_void;
    use std::ptr::{null, null_mut};
    use std::sync::OnceLock;

    #[repr(C)]
    struct GdiplusStartupInput {
        gdiplus_version: u32,
        debug_event_callback: *const c_void,
        suppress_background_thread: i32,
        suppress_external_codecs: i32,
    }

    #[repr(C)]
    struct Guid {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }

    // Windows GDI+ 官方内置 PNG 编码器 CLSID: {557CF406-1A04-11D3-9A73-0000F81EF32E}
    const PNG_CLSID: Guid = Guid {
        data1: 0x557CF406,
        data2: 0x1A04,
        data3: 0x11D3,
        data4: [0x9A, 0x73, 0x00, 0x00, 0xF8, 0x1E, 0xF3, 0x2E],
    };

    const GMEM_MOVEABLE: u32 = 0x0002;
    const PIXEL_FORMAT_32BPP_ARGB: i32 = 0x0026_200A;
    const SMOOTHING_MODE_HIGH_QUALITY: i32 = 2;
    const INTERPOLATION_MODE_HIGH_QUALITY_BICUBIC: i32 = 7;

    #[repr(C)]
    struct IUnknownVtbl {
        query_interface: *const c_void,
        add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
        release: unsafe extern "system" fn(*mut c_void) -> u32,
    }

    unsafe fn com_release(ptr: *mut c_void) {
        if !ptr.is_null() {
            let vtbl = *(ptr as *const *const IUnknownVtbl);
            ((*vtbl).release)(ptr);
        }
    }

    struct GdiplusRuntime {
        _kernel32: libloading::Library,
        _ole32: libloading::Library,
        _gdiplus: libloading::Library,
        _token: usize,
        global_alloc: unsafe extern "system" fn(u32, usize) -> *mut c_void,
        global_lock: unsafe extern "system" fn(*mut c_void) -> *mut u8,
        global_unlock: unsafe extern "system" fn(*mut c_void) -> i32,
        global_size: unsafe extern "system" fn(*mut c_void) -> usize,
        global_free: unsafe extern "system" fn(*mut c_void) -> *mut c_void,
        create_stream: unsafe extern "system" fn(*mut c_void, i32, *mut *mut c_void) -> i32,
        get_hglobal: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32,
        load_from_stream: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32,
        get_width: unsafe extern "system" fn(*mut c_void, *mut u32) -> i32,
        get_height: unsafe extern "system" fn(*mut c_void, *mut u32) -> i32,
        create_bitmap:
            unsafe extern "system" fn(i32, i32, i32, i32, *const u8, *mut *mut c_void) -> i32,
        get_graphics: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32,
        set_smoothing: unsafe extern "system" fn(*mut c_void, i32) -> i32,
        set_interp: unsafe extern "system" fn(*mut c_void, i32) -> i32,
        graphics_clear: unsafe extern "system" fn(*mut c_void, u32) -> i32,
        draw_image_rect:
            unsafe extern "system" fn(*mut c_void, *mut c_void, i32, i32, i32, i32) -> i32,
        save_to_stream:
            unsafe extern "system" fn(*mut c_void, *mut c_void, *const Guid, *const c_void) -> i32,
        dispose_image: unsafe extern "system" fn(*mut c_void) -> i32,
        delete_graphics: unsafe extern "system" fn(*mut c_void) -> i32,
    }

    static GDIPLUS: OnceLock<Result<GdiplusRuntime, String>> = OnceLock::new();

    fn gdiplus_runtime() -> Result<&'static GdiplusRuntime, String> {
        GDIPLUS
            .get_or_init(|| unsafe {
                let kernel32 = libloading::Library::new("kernel32.dll")
                    .map_err(|e| format!("加载 kernel32 失败：{e}"))?;
                let ole32 = libloading::Library::new("ole32.dll")
                    .map_err(|e| format!("加载 ole32 失败：{e}"))?;
                let gdiplus = libloading::Library::new("gdiplus.dll")
                    .map_err(|e| format!("加载 gdiplus 失败：{e}"))?;

                let global_alloc = *kernel32
                    .get::<unsafe extern "system" fn(u32, usize) -> *mut c_void>(b"GlobalAlloc\0")
                    .map_err(|e| e.to_string())?;
                let global_lock = *kernel32
                    .get::<unsafe extern "system" fn(*mut c_void) -> *mut u8>(b"GlobalLock\0")
                    .map_err(|e| e.to_string())?;
                let global_unlock = *kernel32
                    .get::<unsafe extern "system" fn(*mut c_void) -> i32>(b"GlobalUnlock\0")
                    .map_err(|e| e.to_string())?;
                let global_size = *kernel32
                    .get::<unsafe extern "system" fn(*mut c_void) -> usize>(b"GlobalSize\0")
                    .map_err(|e| e.to_string())?;
                let global_free = *kernel32
                    .get::<unsafe extern "system" fn(*mut c_void) -> *mut c_void>(b"GlobalFree\0")
                    .map_err(|e| e.to_string())?;

                let create_stream = *ole32
                    .get::<unsafe extern "system" fn(*mut c_void, i32, *mut *mut c_void) -> i32>(
                        b"CreateStreamOnHGlobal\0",
                    )
                    .map_err(|e| e.to_string())?;
                let get_hglobal = *ole32
                    .get::<unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32>(
                        b"GetHGlobalFromStream\0",
                    )
                    .map_err(|e| e.to_string())?;

                let startup = *gdiplus
                    .get::<unsafe extern "system" fn(
                        *mut usize,
                        *const GdiplusStartupInput,
                        *mut c_void,
                    ) -> i32>(b"GdiplusStartup\0")
                    .map_err(|e| e.to_string())?;
                let load_from_stream = *gdiplus
                    .get::<unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32>(
                        b"GdipLoadImageFromStream\0",
                    )
                    .map_err(|e| e.to_string())?;
                let get_width = *gdiplus
                    .get::<unsafe extern "system" fn(*mut c_void, *mut u32) -> i32>(
                        b"GdipGetImageWidth\0",
                    )
                    .map_err(|e| e.to_string())?;
                let get_height = *gdiplus
                    .get::<unsafe extern "system" fn(*mut c_void, *mut u32) -> i32>(
                        b"GdipGetImageHeight\0",
                    )
                    .map_err(|e| e.to_string())?;
                let create_bitmap = *gdiplus
                    .get::<unsafe extern "system" fn(
                        i32,
                        i32,
                        i32,
                        i32,
                        *const u8,
                        *mut *mut c_void,
                    ) -> i32>(b"GdipCreateBitmapFromScan0\0")
                    .map_err(|e| e.to_string())?;
                let get_graphics = *gdiplus
                    .get::<unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> i32>(
                        b"GdipGetImageGraphicsContext\0",
                    )
                    .map_err(|e| e.to_string())?;
                let set_smoothing = *gdiplus
                    .get::<unsafe extern "system" fn(*mut c_void, i32) -> i32>(
                        b"GdipSetSmoothingMode\0",
                    )
                    .map_err(|e| e.to_string())?;
                let set_interp = *gdiplus
                    .get::<unsafe extern "system" fn(*mut c_void, i32) -> i32>(
                        b"GdipSetInterpolationMode\0",
                    )
                    .map_err(|e| e.to_string())?;
                let graphics_clear = *gdiplus
                    .get::<unsafe extern "system" fn(*mut c_void, u32) -> i32>(
                        b"GdipGraphicsClear\0",
                    )
                    .map_err(|e| e.to_string())?;
                let draw_image_rect = *gdiplus
                    .get::<unsafe extern "system" fn(
                        *mut c_void,
                        *mut c_void,
                        i32,
                        i32,
                        i32,
                        i32,
                    ) -> i32>(b"GdipDrawImageRectI\0")
                    .map_err(|e| e.to_string())?;
                let save_to_stream = *gdiplus
                    .get::<unsafe extern "system" fn(
                        *mut c_void,
                        *mut c_void,
                        *const Guid,
                        *const c_void,
                    ) -> i32>(b"GdipSaveImageToStream\0")
                    .map_err(|e| e.to_string())?;
                let dispose_image = *gdiplus
                    .get::<unsafe extern "system" fn(*mut c_void) -> i32>(b"GdipDisposeImage\0")
                    .map_err(|e| e.to_string())?;
                let delete_graphics = *gdiplus
                    .get::<unsafe extern "system" fn(*mut c_void) -> i32>(
                        b"GdipDeleteGraphics\0",
                    )
                    .map_err(|e| e.to_string())?;

                let mut token: usize = 0;
                let startup_input = GdiplusStartupInput {
                    gdiplus_version: 1,
                    debug_event_callback: null(),
                    suppress_background_thread: 0,
                    suppress_external_codecs: 0,
                };
                if startup(&mut token, &startup_input, null_mut()) != 0 {
                    return Err("初始化 GDI+ 失败".into());
                }

                Ok(GdiplusRuntime {
                    _kernel32: kernel32,
                    _ole32: ole32,
                    _gdiplus: gdiplus,
                    _token: token,
                    global_alloc,
                    global_lock,
                    global_unlock,
                    global_size,
                    global_free,
                    create_stream,
                    get_hglobal,
                    load_from_stream,
                    get_width,
                    get_height,
                    create_bitmap,
                    get_graphics,
                    set_smoothing,
                    set_interp,
                    graphics_clear,
                    draw_image_rect,
                    save_to_stream,
                    dispose_image,
                    delete_graphics,
                })
            })
            .as_ref()
            .map_err(|e| e.clone())
    }

    /// 使用进程级缓存的 `gdiplus.dll` 将 WMF / EMF 矢量图高质量渲染并编码为 PNG 字节。
    pub fn convert_metafile_to_png(input: &[u8]) -> Result<Vec<u8>, String> {
        if input.is_empty() {
            return Err("矢量图数据为空".into());
        }
        let rt = gdiplus_runtime()?;
        unsafe {
            let hmem = (rt.global_alloc)(GMEM_MOVEABLE, input.len());
            if hmem.is_null() {
                return Err("分配内存失败".into());
            }
            let ptr = (rt.global_lock)(hmem);
            if ptr.is_null() {
                (rt.global_free)(hmem);
                return Err("锁定内存失败".into());
            }
            std::ptr::copy_nonoverlapping(input.as_ptr(), ptr, input.len());
            (rt.global_unlock)(hmem);

            let mut in_stream: *mut c_void = null_mut();
            if (rt.create_stream)(hmem, 1, &mut in_stream) < 0 || in_stream.is_null() {
                (rt.global_free)(hmem);
                return Err("创建输入流失败".into());
            }

            let mut src_img: *mut c_void = null_mut();
            let load_status = (rt.load_from_stream)(in_stream, &mut src_img);
            com_release(in_stream);
            if load_status != 0 || src_img.is_null() {
                return Err(format!("GDI+ 无法解码矢量图 (status={load_status})"));
            }

            let mut w: u32 = 0;
            let mut h: u32 = 0;
            let _ = (rt.get_width)(src_img, &mut w);
            let _ = (rt.get_height)(src_img, &mut h);
            if w == 0 || h == 0 {
                (rt.dispose_image)(src_img);
                return Err("矢量图尺寸无效".into());
            }

            // 对小尺寸 MathType 公式预览图做 2x 超采样，同时限制最大边在 2048px 以内
            let max_side = w.max(h);
            let scale = if max_side < 512 {
                2.0_f64
            } else if max_side > 2048 {
                2048.0 / (max_side as f64)
            } else {
                1.0
            };
            let target_w = ((w as f64 * scale).round() as i32).clamp(1, 2048);
            let target_h = ((h as f64 * scale).round() as i32).clamp(1, 2048);

            let mut bitmap: *mut c_void = null_mut();
            let bmp_status = (rt.create_bitmap)(
                target_w,
                target_h,
                0,
                PIXEL_FORMAT_32BPP_ARGB,
                null(),
                &mut bitmap,
            );
            if bmp_status != 0 || bitmap.is_null() {
                (rt.dispose_image)(src_img);
                return Err("创建位图失败".into());
            }

            let mut graphics: *mut c_void = null_mut();
            let g_status = (rt.get_graphics)(bitmap, &mut graphics);
            if g_status != 0 || graphics.is_null() {
                (rt.dispose_image)(bitmap);
                (rt.dispose_image)(src_img);
                return Err("创建绘制上下文失败".into());
            }

            let _ = (rt.graphics_clear)(graphics, 0x0000_0000);
            let _ = (rt.set_smoothing)(graphics, SMOOTHING_MODE_HIGH_QUALITY);
            let _ = (rt.set_interp)(graphics, INTERPOLATION_MODE_HIGH_QUALITY_BICUBIC);
            let draw_status = (rt.draw_image_rect)(graphics, src_img, 0, 0, target_w, target_h);
            (rt.delete_graphics)(graphics);
            (rt.dispose_image)(src_img);
            if draw_status != 0 {
                (rt.dispose_image)(bitmap);
                return Err("渲染矢量图失败".into());
            }

            let mut out_stream: *mut c_void = null_mut();
            if (rt.create_stream)(null_mut(), 1, &mut out_stream) < 0 || out_stream.is_null() {
                (rt.dispose_image)(bitmap);
                return Err("创建输出流失败".into());
            }

            let save_status = (rt.save_to_stream)(bitmap, out_stream, &PNG_CLSID, null());
            (rt.dispose_image)(bitmap);
            if save_status != 0 {
                com_release(out_stream);
                return Err("编码 PNG 失败".into());
            }

            let mut out_hglobal: *mut c_void = null_mut();
            if (rt.get_hglobal)(out_stream, &mut out_hglobal) < 0 || out_hglobal.is_null() {
                com_release(out_stream);
                return Err("读取输出 PNG 缓冲区失败".into());
            }
            let size = (rt.global_size)(out_hglobal);
            let out_ptr = (rt.global_lock)(out_hglobal);
            if out_ptr.is_null() || size == 0 {
                com_release(out_stream);
                return Err("输出 PNG 数据为空".into());
            }
            let png_bytes = std::slice::from_raw_parts(out_ptr, size).to_vec();
            (rt.global_unlock)(out_hglobal);
            com_release(out_stream);

            if !png_bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
                return Err("编码输出不是有效 PNG".into());
            }
            Ok(png_bytes)
        }
    }
}

#[cfg(not(target_os = "windows"))]
pub(super) mod gdiplus_convert {
    pub fn convert_metafile_to_png(_input: &[u8]) -> Result<Vec<u8>, String> {
        Err("当前平台不支持 GDI+ 矢量图转码".into())
    }
}
