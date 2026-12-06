use serde::Serialize;
use std::path::{Path, PathBuf};
use tauri::{ipc::Response, State};
use windows::{
    Graphics::Imaging::{
        BitmapAlphaMode, BitmapDecoder, BitmapEncoder, BitmapInterpolationMode, BitmapPixelFormat,
        BitmapTransform, ColorManagementMode, ExifOrientationMode,
    },
    Storage::Streams::{DataReader, DataWriter, InMemoryRandomAccessStream},
};

use crate::{core::win32::WinRtScope, explorer::DocumentKind, AllowedFiles};

const MAX_IMAGE_BYTES: u64 = 128 * 1024 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageMeta {
    pub name: String,
    pub path: String,
    pub format: String,
    pub mime: String,
    pub file_size: u64,
    pub width: u32,
    pub height: u32,
    pub page_count: u32,
    pub needs_transcode: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub doc_token: Option<String>,
}

fn image_format_info(path: &Path) -> Option<(&'static str, &'static str, bool)> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some(("PNG", "image/png", false)),
        "jpg" | "jpeg" => Some(("JPEG", "image/jpeg", false)),
        "webp" => Some(("WebP", "image/webp", false)),
        "gif" => Some(("GIF", "image/gif", false)),
        "bmp" => Some(("BMP", "image/bmp", false)),
        "ico" => Some(("ICO", "image/x-icon", false)),
        "svg" => Some(("SVG", "image/svg+xml", false)),
        "avif" => Some(("AVIF", "image/avif", false)),
        "tif" | "tiff" => Some(("TIFF", "image/png", true)),
        "heic" | "heif" => Some(("HEIC", "image/png", true)),
        _ => None,
    }
}

fn authorized_image_path(path: &str, state: &AllowedFiles) -> Result<PathBuf, String> {
    state.authorize_kind(path, DocumentKind::Image, "请选择支持的图片文件")
}

fn stream_from_bytes(bytes: &[u8]) -> windows::core::Result<InMemoryRandomAccessStream> {
    let stream = InMemoryRandomAccessStream::new()?;
    let writer = DataWriter::CreateDataWriter(&stream)?;
    writer.WriteBytes(bytes)?;
    writer.StoreAsync()?.join()?;
    writer.FlushAsync()?.join()?;
    let _ = writer.DetachStream()?;
    stream.Seek(0)?;
    Ok(stream)
}

fn bytes_from_stream(stream: &InMemoryRandomAccessStream) -> windows::core::Result<Vec<u8>> {
    let size = usize::try_from(stream.Size()?)
        .map_err(|_| windows::core::Error::from_hresult(windows::core::HRESULT(0x8007000E_u32 as i32)))?;
    stream.Seek(0)?;
    let reader = DataReader::CreateDataReader(stream)?;
    reader.LoadAsync(size as u32)?.join()?;
    let mut output = vec![0u8; size];
    reader.ReadBytes(&mut output)?;
    let _ = reader.DetachStream()?;
    Ok(output)
}

fn probe_wic_meta(bytes: &[u8]) -> windows::core::Result<(u32, u32, u32)> {
    let _scope = WinRtScope::start()?;
    let stream = stream_from_bytes(bytes)?;
    let decoder = BitmapDecoder::CreateAsync(&stream)?.join()?;
    let pages = decoder.FrameCount()?.max(1);
    let width = decoder.OrientedPixelWidth()?;
    let height = decoder.OrientedPixelHeight()?;
    Ok((width, height, pages))
}

fn decode_to_png_wic(bytes: &[u8], page: u32, max_edge: Option<u32>) -> windows::core::Result<Vec<u8>> {
    let _scope = WinRtScope::start()?;
    let stream = stream_from_bytes(bytes)?;
    let decoder = BitmapDecoder::CreateAsync(&stream)?.join()?;
    let pages = decoder.FrameCount()?.max(1);
    let frame_index = page.min(pages - 1);
    let frame = decoder.GetFrameAsync(frame_index)?.join()?;
    let raw_w = frame.PixelWidth()?;
    let raw_h = frame.PixelHeight()?;
    let oriented_w = frame.OrientedPixelWidth()?;
    let oriented_h = frame.OrientedPixelHeight()?;

    let transform = BitmapTransform::new()?;
    let (out_w, out_h) = if let Some(limit) = max_edge.filter(|&v| v > 0) {
        let longest = oriented_w.max(oriented_h);
        if longest > limit {
            let scale = limit as f64 / longest as f64;
            let scaled_raw_w = ((raw_w as f64 * scale).round() as u32).max(1);
            let scaled_raw_h = ((raw_h as f64 * scale).round() as u32).max(1);
            transform.SetScaledWidth(scaled_raw_w)?;
            transform.SetScaledHeight(scaled_raw_h)?;
            transform.SetInterpolationMode(BitmapInterpolationMode::Fant)?;
            (
                ((oriented_w as f64 * scale).round() as u32).max(1),
                ((oriented_h as f64 * scale).round() as u32).max(1),
            )
        } else {
            (oriented_w, oriented_h)
        }
    } else {
        (oriented_w, oriented_h)
    };

    let pixel_data = frame
        .GetPixelDataTransformedAsync(
            BitmapPixelFormat::Rgba8,
            BitmapAlphaMode::Straight,
            &transform,
            ExifOrientationMode::RespectExifOrientation,
            ColorManagementMode::ColorManageToSRgb,
        )?
        .join()?;
    let pixels = pixel_data.DetachPixelData()?;

    let out_stream = InMemoryRandomAccessStream::new()?;
    let encoder = BitmapEncoder::CreateAsync(BitmapEncoder::PngEncoderId()?, &out_stream)?.join()?;
    encoder.SetPixelData(
        BitmapPixelFormat::Rgba8,
        BitmapAlphaMode::Straight,
        out_w,
        out_h,
        96.0,
        96.0,
        &pixels,
    )?;
    encoder.FlushAsync()?.join()?;
    bytes_from_stream(&out_stream)
}

fn friendly_decode_error(format: &str, err: windows::core::Error) -> String {
    if format == "HEIC" {
        return format!("无法解码 HEIC/HEIF 图片：请在 Microsoft Store 安装「HEIF 图像扩展」或转换为 PNG/JPG 后查看（{err}）");
    }
    format!("无法解码 {format} 图片：{err}")
}

fn read_meta_from_path(path: &Path) -> Result<ImageMeta, String> {
    let (format, mime, needs_transcode) =
        image_format_info(path).ok_or_else(|| "不支持的图片格式".to_string())?;
    let metadata = std::fs::metadata(path).map_err(|e| format!("无法读取图片信息：{e}"))?;
    let file_size = metadata.len();
    if file_size == 0 {
        return Err("图片文件为空".into());
    }
    if file_size > MAX_IMAGE_BYTES {
        return Err("图片文件超过 128 MiB，暂不支持直接打开".into());
    }
    let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
    let path_str = path.to_string_lossy().into_owned();

    if format == "SVG" {
        return Ok(ImageMeta {
            name,
            path: path_str,
            format: format.into(),
            mime: mime.into(),
            file_size,
            width: 0,
            height: 0,
            page_count: 1,
            needs_transcode: false,
            doc_token: None,
        });
    }

    let bytes = std::fs::read(path).map_err(|e| format!("读取图片失败：{e}"))?;
    let (width, height, page_count) = match probe_wic_meta(&bytes) {
        Ok(values) => values,
        Err(err) if needs_transcode => return Err(friendly_decode_error(format, err)),
        // WebView2 原生支持但当前系统 WIC 未装编码器的格式（如部分 AVIF/WebP），交由前端 <img> 直接解码
        Err(_) => (0, 0, 1),
    };

    Ok(ImageMeta {
        name,
        path: path_str,
        format: format.into(),
        mime: mime.into(),
        file_size,
        width,
        height,
        page_count,
        needs_transcode,
        doc_token: None,
    })
}

fn read_bytes_from_path(path: &Path, page: u32, max_edge: Option<u32>) -> Result<Vec<u8>, String> {
    let (format, _, needs_transcode) =
        image_format_info(path).ok_or_else(|| "不支持的图片格式".to_string())?;
    let metadata = std::fs::metadata(path).map_err(|e| format!("无法读取图片信息：{e}"))?;
    if metadata.len() == 0 {
        return Err("图片文件为空".into());
    }
    if metadata.len() > MAX_IMAGE_BYTES {
        return Err("图片文件超过 128 MiB，暂不支持直接打开".into());
    }
    let bytes = std::fs::read(path).map_err(|e| format!("读取图片失败：{e}"))?;
    if format == "SVG" {
        return Ok(bytes);
    }
    if needs_transcode {
        return decode_to_png_wic(&bytes, page, max_edge)
            .map_err(|err| friendly_decode_error(format, err));
    }
    // 动图（GIF/WebP）与普通大小图片直接原字节透传以保留动画与最佳清晰度；超大静态图按需降采样
    if let Some(limit) = max_edge.filter(|&v| v > 0) {
        if format != "GIF" && format != "WebP" {
            if let Ok((w, h, pages)) = probe_wic_meta(&bytes) {
                if pages <= 1 && w.max(h) > limit {
                    if let Ok(transcoded) = decode_to_png_wic(&bytes, 0, Some(limit)) {
                        return Ok(transcoded);
                    }
                }
            }
        }
    }
    Ok(bytes)
}

pub(crate) fn read_image_response(
    path: &Path,
    page: u32,
    max_edge: Option<u32>,
) -> Result<(&'static str, Vec<u8>), String> {
    let (_, base_mime, needs_transcode) =
        image_format_info(path).ok_or_else(|| "不支持的图片格式".to_string())?;
    let bytes = read_bytes_from_path(path, page, max_edge)?;
    let mime = if needs_transcode || max_edge.is_some_and(|v| v > 0) {
        "image/png"
    } else {
        base_mime
    };
    Ok((mime, bytes))
}

#[tauri::command]
pub async fn read_image_meta(
    path: String,
    state: State<'_, AllowedFiles>,
    docs: State<'_, crate::localdoc::LocalDocRegistry>,
) -> Result<ImageMeta, String> {
    let canonical = authorized_image_path(&path, &state)?;
    let token = docs.register(DocumentKind::Image, canonical.clone());
    let mut meta = tauri::async_runtime::spawn_blocking(move || read_meta_from_path(&canonical))
        .await
        .map_err(|e| e.to_string())??;
    meta.doc_token = Some(token);
    Ok(meta)
}

#[tauri::command]
pub async fn read_image_bytes(
    path: String,
    page: Option<u32>,
    max_edge: Option<u32>,
    state: State<'_, AllowedFiles>,
) -> Result<Response, String> {
    let canonical = authorized_image_path(&path, &state)?;
    let page = page.unwrap_or(0);
    let bytes = tauri::async_runtime::spawn_blocking(move || read_bytes_from_path(&canonical, page, max_edge))
        .await
        .map_err(|e| e.to_string())??;
    Ok(Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::SystemTime;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(label: &str) -> Self {
            let stamp = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_nanos();
            let path = std::env::temp_dir().join(format!("pdfreader-img-{label}-{}-{stamp}", std::process::id()));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn make_png(width: u32, height: u32) -> Vec<u8> {
        let _scope = WinRtScope::start().unwrap();
        let stream = InMemoryRandomAccessStream::new().unwrap();
        let encoder = BitmapEncoder::CreateAsync(BitmapEncoder::PngEncoderId().unwrap(), &stream)
            .unwrap()
            .join()
            .unwrap();
        let pixels = vec![200u8; (width * height * 4) as usize];
        encoder
            .SetPixelData(
                BitmapPixelFormat::Rgba8,
                BitmapAlphaMode::Straight,
                width,
                height,
                96.0,
                96.0,
                &pixels,
            )
            .unwrap();
        encoder.FlushAsync().unwrap().join().unwrap();
        bytes_from_stream(&stream).unwrap()
    }

    fn make_tiff(width: u32, height: u32) -> Vec<u8> {
        let _scope = WinRtScope::start().unwrap();
        let stream = InMemoryRandomAccessStream::new().unwrap();
        let encoder = BitmapEncoder::CreateAsync(BitmapEncoder::TiffEncoderId().unwrap(), &stream)
            .unwrap()
            .join()
            .unwrap();
        let pixels = vec![128u8; (width * height * 4) as usize];
        encoder
            .SetPixelData(
                BitmapPixelFormat::Rgba8,
                BitmapAlphaMode::Straight,
                width,
                height,
                96.0,
                96.0,
                &pixels,
            )
            .unwrap();
        encoder.FlushAsync().unwrap().join().unwrap();
        bytes_from_stream(&stream).unwrap()
    }

    #[test]
    fn reads_png_svg_and_transcodes_tiff_via_wic() {
        let dir = TempDir::new("formats");
        let png_path = dir.0.join("sample.png");
        let svg_path = dir.0.join("vector.svg");
        let tiff_path = dir.0.join("scan.tiff");

        std::fs::write(&png_path, make_png(16, 12)).unwrap();
        std::fs::write(&svg_path, b"<svg xmlns='http://www.w3.org/2000/svg' width='20' height='10'></svg>").unwrap();
        std::fs::write(&tiff_path, make_tiff(24, 18)).unwrap();

        let png_meta = read_meta_from_path(&png_path).unwrap();
        assert_eq!((png_meta.format.as_str(), png_meta.width, png_meta.height, png_meta.page_count), ("PNG", 16, 12, 1));
        assert!(!png_meta.needs_transcode);

        let svg_meta = read_meta_from_path(&svg_path).unwrap();
        assert_eq!((svg_meta.format.as_str(), svg_meta.mime.as_str()), ("SVG", "image/svg+xml"));

        let tiff_meta = read_meta_from_path(&tiff_path).unwrap();
        assert_eq!((tiff_meta.format.as_str(), tiff_meta.width, tiff_meta.height, tiff_meta.page_count), ("TIFF", 24, 18, 1));
        assert!(tiff_meta.needs_transcode);

        let png_bytes = read_bytes_from_path(&tiff_path, 0, None).unwrap();
        assert!(png_bytes.starts_with(b"\x89PNG\r\n\x1a\n"));

        let downscaled = read_bytes_from_path(&tiff_path, 0, Some(12)).unwrap();
        let (dw, dh, _) = probe_wic_meta(&downscaled).unwrap();
        assert_eq!((dw, dh), (12, 9));
    }
}
