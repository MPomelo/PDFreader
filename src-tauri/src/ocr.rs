use serde::{Deserialize, Serialize};
use std::sync::{Arc, Mutex};
use tauri::{ipc::Request, State};
use windows::{
    core::HSTRING, Globalization::Language, Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap},
    Media::Ocr::OcrEngine, Security::Cryptography::CryptographicBuffer,
    Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED},
};

const MAX_PIXELS: usize = 12_000_000;

struct Runtime;
impl Runtime {
    fn start() -> windows::core::Result<Self> {
        unsafe { RoInitialize(RO_INIT_MULTITHREADED)?; }
        Ok(Self)
    }
}
impl Drop for Runtime {
    fn drop(&mut self) { unsafe { RoUninitialize(); } }
}

#[derive(Serialize)]
pub struct Languages {
    languages: Vec<(String, String)>,
    max_dimension: u32,
}

#[derive(Deserialize)]
struct Image {
    id: String,
    width: u32,
    height: u32,
    language: String,
    split: bool,
}

struct Job {
    id: String,
    cancelled: bool,
    cancel_operation: Option<Box<dyn Fn() + Send>>,
}

#[derive(Clone, Default)]
pub struct OcrState(Arc<Mutex<Option<Job>>>);

#[tauri::command]
pub async fn ocr_languages() -> Result<Languages, String> {
    tauri::async_runtime::spawn_blocking(|| -> windows::core::Result<Languages> {
        let _runtime = Runtime::start()?;
        let languages = OcrEngine::AvailableRecognizerLanguages()?.into_iter()
            .map(|language| Ok((language.LanguageTag()?.to_string(), language.DisplayName()?.to_string()))).collect::<windows::core::Result<_>>()?;
        Ok(Languages { languages, max_dimension: OcrEngine::MaxImageDimension()? })
    }).await.map_err(|e| e.to_string())?.map_err(|e| format!("Windows OCR 不可用：{e}"))
}

fn recognize(engine: &OcrEngine, pixels: &[u8], width: u32, height: u32, state: &OcrState) -> windows::core::Result<String> {
    let buffer = CryptographicBuffer::CreateFromByteArray(pixels)?;
    let bitmap = SoftwareBitmap::CreateCopyFromBuffer(&buffer, BitmapPixelFormat::Gray8, width as i32, height as i32)?;
    let operation = {
        let mut current = state.0.lock().map_err(|_| windows::core::Error::from_hresult(windows::core::HRESULT(0x80004005_u32 as i32)))?;
        let job = current.as_mut().filter(|job| !job.cancelled).ok_or_else(windows::core::Error::empty)?;
        let operation = engine.RecognizeAsync(&bitmap)?;
        let interrupt = operation.clone();
        job.cancel_operation = Some(Box::new(move || { let _ = interrupt.Cancel(); }));
        operation
    };
    let result = operation.join()?;
    let lines = result.Lines()?.into_iter().map(|line| line.Text().map(|text| text.to_string()))
        .collect::<windows::core::Result<Vec<_>>>()?;
    Ok(lines.join("\n"))
}

#[tauri::command]
pub async fn ocr_recognize(request: Request<'_>, state: State<'_, OcrState>) -> Result<String, String> {
    let (image, pixels) = crate::binary_request::<Image>(&request)?;
    let width = image.width as usize;
    let height = image.height as usize;
    if width == 0 || height == 0 || width.checked_mul(height) != Some(pixels.len()) || pixels.len() > MAX_PIXELS
        || image.language.len() > 64 || !crate::text_drafts::valid_id(&image.id) {
        return Err("OCR 图像信息或大小无效".into());
    }
    let pixels = pixels.to_vec();
    {
        let mut current = state.0.lock().map_err(|e| e.to_string())?;
        if current.is_some() { return Err("请等待上一次识别结束".into()); }
        *current = Some(Job { id: image.id.clone(), cancelled: false, cancel_operation: None });
    }
    let state = state.inner().clone();
    let worker = state.clone();
    let result = tauri::async_runtime::spawn_blocking(move || -> Result<String, String> {
        let run = || -> windows::core::Result<String> {
            let _runtime = Runtime::start()?;
            let max = OcrEngine::MaxImageDimension()?;
            if image.width > max || image.height > max {
                return Err(windows::core::Error::from_hresult(windows::core::HRESULT(0x80070057_u32 as i32)));
            }
            let language = Language::CreateLanguage(&HSTRING::from(image.language))?;
            let engine = OcrEngine::TryCreateFromLanguage(&language)?;
            if !image.split || width < 2 { return recognize(&engine, &pixels, image.width, image.height, &worker); }
            let center = width / 2;
            let mut columns = [Vec::with_capacity(center * height), Vec::with_capacity((width - center) * height)];
            for row in pixels.chunks_exact(width) {
                columns[0].extend_from_slice(&row[..center]);
                columns[1].extend_from_slice(&row[center..]);
            }
            let left = recognize(&engine, &columns[0], center as u32, image.height, &worker)?;
            let right = recognize(&engine, &columns[1], (width - center) as u32, image.height, &worker)?;
            Ok([left, right].into_iter().filter(|text| !text.is_empty()).collect::<Vec<_>>().join("\n\n"))
        };
        run().map_err(|e| format!("识别失败，请检查 Windows OCR 语言包：{e}"))
    }).await;
    let job = state.0.lock().map_err(|e| e.to_string())?.take();
    if job.is_some_and(|job| job.cancelled) { return Err("识别已取消".into()); }
    result.map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn ocr_cancel(state: State<'_, OcrState>, id: String) -> Result<(), String> {
    let mut current = state.0.lock().map_err(|e| e.to_string())?;
    if let Some(job) = current.as_mut().filter(|job| job.id == id) {
        job.cancelled = true;
        if let Some(cancel) = job.cancel_operation.take() { cancel(); }
    }
    Ok(())
}
