//! 零拷贝本地文档自定义协议 `localdoc://`（Windows WebView2 映射为 `http://localdoc.localhost/...`）。
//!
//! 路由：
//! - `GET|HEAD /pdf/<token>`：支持 HTTP Range (`206 Partial Content`)，按需 seek 读取分片，避免整文件 IPC 与 JS 堆拷贝；
//! - `GET|HEAD /image/<token>?page=0&maxEdge=...`：直连本地图片或 WIC 转码页，替代 IPC 字节拷贝与 Blob URL。
//!
//! 安全模型：所有 token 均由已通过 `AllowedFiles` 授权的命令签发，响应前二次校验 `AllowedFiles`。

use std::{
    collections::HashMap,
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
};
use tauri::{
    http::{header, Method, Request, Response, StatusCode},
    Manager, UriSchemeContext, UriSchemeResponder,
};

use crate::{explorer::DocumentKind, image_viewer, AllowedFiles};

const MAX_RANGE_CHUNK: u64 = 16 * 1024 * 1024;
const MAX_REGISTERED_TOKENS: usize = 512;

#[derive(Clone)]
struct RegisteredDoc {
    kind: DocumentKind,
    path: PathBuf,
}

#[derive(Default)]
pub struct LocalDocRegistry {
    next_id: AtomicU64,
    by_token: Mutex<HashMap<String, RegisteredDoc>>,
    by_path: Mutex<HashMap<(DocumentKind, PathBuf), String>>,
}

impl LocalDocRegistry {
    pub fn register(&self, kind: DocumentKind, canonical_path: PathBuf) -> String {
        let key = (kind, canonical_path.clone());
        if let Ok(by_path) = self.by_path.lock() {
            if let Some(existing) = by_path.get(&key) {
                return existing.clone();
            }
        }
        let seq = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let token = format!("d{}-{seq:x}", std::process::id());
        if let (Ok(mut by_token), Ok(mut by_path)) = (self.by_token.lock(), self.by_path.lock()) {
            if by_token.len() >= MAX_REGISTERED_TOKENS {
                by_token.clear();
                by_path.clear();
            }
            by_token.insert(
                token.clone(),
                RegisteredDoc {
                    kind,
                    path: canonical_path,
                },
            );
            by_path.insert(key, token.clone());
        }
        token
    }

    fn resolve(&self, expected: DocumentKind, token: &str) -> Option<PathBuf> {
        let guard = self.by_token.lock().ok()?;
        let entry = guard.get(token)?;
        (entry.kind == expected).then(|| entry.path.clone())
    }
}

fn build_error(status: StatusCode, message: &str) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(message.as_bytes().to_vec())
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

fn parse_byte_range(raw: &str, total: u64) -> Option<Result<(u64, u64), ()>> {
    let spec = raw.trim().strip_prefix("bytes=")?;
    // 仅处理单段 Range；PDF.js 仅发起单段 bytes=start-end 请求
    let first = spec.split(',').next()?.trim();
    let (start_s, end_s) = first.split_once('-')?;
    if total == 0 {
        return Some(Err(()));
    }
    if start_s.is_empty() {
        let suffix: u64 = end_s.parse().ok()?;
        if suffix == 0 {
            return Some(Err(()));
        }
        let start = total.saturating_sub(suffix);
        return Some(Ok((start, total - 1)));
    }
    let start: u64 = start_s.parse().ok()?;
    if start >= total {
        return Some(Err(()));
    }
    let end = if end_s.is_empty() {
        (start.saturating_add(MAX_RANGE_CHUNK - 1)).min(total - 1)
    } else {
        let parsed: u64 = end_s.parse().ok()?;
        if parsed < start {
            return Some(Err(()));
        }
        parsed.min(total - 1)
    };
    Some(Ok((start, end)))
}

fn parse_query_u32(query: &str, key: &str) -> Option<u32> {
    query.split('&').find_map(|pair| {
        let (k, v) = pair.split_once('=')?;
        (k == key).then(|| v.parse::<u32>().ok()).flatten()
    })
}

fn serve_pdf(path: &Path, method: &Method, range_header: Option<&str>) -> Response<Vec<u8>> {
    let Ok(mut file) = File::open(path) else {
        return build_error(StatusCode::NOT_FOUND, "PDF 文件无法打开");
    };
    let Ok(meta) = file.metadata() else {
        return build_error(StatusCode::INTERNAL_SERVER_ERROR, "无法读取文件信息");
    };
    let total = meta.len();
    if total < 5 {
        return build_error(StatusCode::UNPROCESSABLE_ENTITY, "文件不是有效的 PDF");
    }

    let base_headers = |builder: tauri::http::response::Builder| {
        builder
            .header(header::CONTENT_TYPE, "application/pdf")
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CACHE_CONTROL, "private, no-store")
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .header(
                header::ACCESS_CONTROL_EXPOSE_HEADERS,
                "Accept-Ranges, Content-Range, Content-Length, Content-Type",
            )
    };

    if method == Method::HEAD {
        return base_headers(Response::builder().status(StatusCode::OK))
            .header(header::CONTENT_LENGTH, total.to_string())
            .body(Vec::new())
            .unwrap_or_else(|_| build_error(StatusCode::INTERNAL_SERVER_ERROR, "响应构建失败"));
    }

    if let Some(raw_range) = range_header {
        match parse_byte_range(raw_range, total) {
            Some(Ok((start, end))) => {
                let len = (end - start + 1).min(MAX_RANGE_CHUNK);
                let actual_end = start + len - 1;
                if file.seek(SeekFrom::Start(start)).is_err() {
                    return build_error(StatusCode::INTERNAL_SERVER_ERROR, "读取偏移失败");
                }
                let mut buf = vec![0u8; len as usize];
                if file.read_exact(&mut buf).is_err() {
                    return build_error(StatusCode::INTERNAL_SERVER_ERROR, "读取分片失败");
                }
                return base_headers(Response::builder().status(StatusCode::PARTIAL_CONTENT))
                    .header(header::CONTENT_LENGTH, buf.len().to_string())
                    .header(
                        header::CONTENT_RANGE,
                        format!("bytes {start}-{actual_end}/{total}"),
                    )
                    .body(buf)
                    .unwrap_or_else(|_| build_error(StatusCode::INTERNAL_SERVER_ERROR, "响应构建失败"));
            }
            Some(Err(())) => {
                return Response::builder()
                    .status(StatusCode::RANGE_NOT_SATISFIABLE)
                    .header(header::CONTENT_RANGE, format!("bytes */{total}"))
                    .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                    .body(Vec::new())
                    .unwrap_or_else(|_| build_error(StatusCode::RANGE_NOT_SATISFIABLE, "无效 Range"));
            }
            None => {}
        }
    }

    // 非 Range 整文件读取（含魔数校验）
    let mut header_bytes = [0u8; 5];
    if file.read_exact(&mut header_bytes).is_err() || &header_bytes != b"%PDF-" {
        return build_error(StatusCode::UNPROCESSABLE_ENTITY, "文件不是有效的 PDF");
    }
    let mut buf = Vec::with_capacity(total as usize);
    buf.extend_from_slice(&header_bytes);
    if file.read_to_end(&mut buf).is_err() {
        return build_error(StatusCode::INTERNAL_SERVER_ERROR, "读取 PDF 失败");
    }
    base_headers(Response::builder().status(StatusCode::OK))
        .header(header::CONTENT_LENGTH, buf.len().to_string())
        .body(buf)
        .unwrap_or_else(|_| build_error(StatusCode::INTERNAL_SERVER_ERROR, "响应构建失败"))
}

fn serve_image(path: &Path, method: &Method, query: &str) -> Response<Vec<u8>> {
    let page = parse_query_u32(query, "page").unwrap_or(0);
    let max_edge = parse_query_u32(query, "maxEdge").filter(|&v| v > 0);
    let (mime, bytes) = match image_viewer::read_image_response(path, page, max_edge) {
        Ok(res) => res,
        Err(err) => return build_error(StatusCode::UNPROCESSABLE_ENTITY, &err),
    };
    let len = bytes.len();
    let body = if method == Method::HEAD { Vec::new() } else { bytes };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CONTENT_LENGTH, len.to_string())
        .header(header::CACHE_CONTROL, "private, max-age=300")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(body)
        .unwrap_or_else(|_| build_error(StatusCode::INTERNAL_SERVER_ERROR, "响应构建失败"))
}

pub fn handle_protocol<R: tauri::Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let method = request.method().clone();
    if method == Method::OPTIONS {
        let resp = Response::builder()
            .status(StatusCode::NO_CONTENT)
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD, OPTIONS")
            .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "Range")
            .body(Vec::new())
            .unwrap_or_else(|_| Response::new(Vec::new()));
        responder.respond(resp);
        return;
    }
    if method != Method::GET && method != Method::HEAD {
        responder.respond(build_error(StatusCode::METHOD_NOT_ALLOWED, "不支持的请求方法"));
        return;
    }

    let uri = request.uri();
    let path_part = uri.path().trim_start_matches('/').to_string();
    let query = uri.query().unwrap_or("").to_string();
    let range_header = request
        .headers()
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);

    let app = ctx.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Some((kind_seg, token)) = path_part.split_once('/') else {
            responder.respond(build_error(StatusCode::BAD_REQUEST, "无效文档请求"));
            return;
        };
        let expected_kind = match kind_seg {
            "pdf" => DocumentKind::Pdf,
            "image" => DocumentKind::Image,
            _ => {
                responder.respond(build_error(StatusCode::NOT_FOUND, "未知文档类型"));
                return;
            }
        };
        let registry = app.state::<LocalDocRegistry>();
        let Some(registered_path) = registry.resolve(expected_kind, token) else {
            responder.respond(build_error(StatusCode::NOT_FOUND, "文档令牌无效或已失效"));
            return;
        };
        let allowed = app.state::<AllowedFiles>();
        let Ok(canonical) = allowed.authorize(&registered_path) else {
            responder.respond(build_error(StatusCode::FORBIDDEN, "文件未经打开操作授权"));
            return;
        };
        let response = match expected_kind {
            DocumentKind::Pdf => serve_pdf(&canonical, &method, range_header.as_deref()),
            DocumentKind::Image => serve_image(&canonical, &method, &query),
            _ => build_error(StatusCode::NOT_FOUND, "不支持的类型"),
        };
        responder.respond(response);
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn byte_range_parsing_and_partial_pdf_streaming_work() {
        assert_eq!(parse_byte_range("bytes=0-9", 100), Some(Ok((0, 9))));
        assert_eq!(parse_byte_range("bytes=90-", 100), Some(Ok((90, 99))));
        assert_eq!(parse_byte_range("bytes=-10", 100), Some(Ok((90, 99))));
        assert_eq!(parse_byte_range("bytes=100-120", 100), Some(Err(())));

        let dir = std::env::temp_dir().join(format!("pdfreader-localdoc-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let pdf = dir.join("sample.pdf");
        let payload = b"%PDF-1.7\n0123456789abcdef";
        fs::write(&pdf, payload).unwrap();

        let head = serve_pdf(&pdf, &Method::HEAD, None);
        assert_eq!(head.status(), StatusCode::OK);
        assert!(head.body().is_empty());
        assert_eq!(
            head.headers().get(header::CONTENT_LENGTH).unwrap().to_str().unwrap(),
            payload.len().to_string()
        );

        let partial = serve_pdf(&pdf, &Method::GET, Some("bytes=9-18"));
        assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(partial.body().as_slice(), b"0123456789");
        assert_eq!(
            partial.headers().get(header::CONTENT_RANGE).unwrap().to_str().unwrap(),
            format!("bytes 9-18/{}", payload.len())
        );

        let oob = serve_pdf(&pdf, &Method::GET, Some("bytes=999-1000"));
        assert_eq!(oob.status(), StatusCode::RANGE_NOT_SATISFIABLE);

        let _ = fs::remove_dir_all(&dir);
    }
}
