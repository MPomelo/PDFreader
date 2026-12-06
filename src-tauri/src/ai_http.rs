// 基于 reqwest（Windows 原生 Schannel TLS + 系统代理 + HTTP/2 + 自动解压）与
// eventsource-stream 的统一 HTTP / SSE 传输层。
// 安全约束：
// 1. 禁止自动跟随重定向，防止凭据跨源泄露或静默重放 POST；
// 2. 本机回环地址使用专用 no_proxy Client，永不被系统代理劫持；
// 3. 严格执行超时、取消中止与响应大小上限，错误提示绝不回显原始响应体或密钥。

use crate::secrets::Secret;
use eventsource_stream::{EventStreamError, Eventsource};
use futures_util::{Stream, StreamExt};
use reqwest::{
    header::{HeaderMap, HeaderName, HeaderValue, ACCEPT, CONTENT_TYPE, LOCATION, WWW_AUTHENTICATE},
    redirect::Policy,
    Client, Method,
};
use std::{
    pin::Pin,
    sync::{
        atomic::{AtomicBool, Ordering},
        OnceLock,
    },
    task::{Context, Poll},
    time::{Duration, Instant},
};

pub const MAX_RESPONSE: usize = 2 * 1024 * 1024;
const USER_AGENT: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) PDFreader/2.3";
const CANCEL_POLL_INTERVAL: Duration = Duration::from_millis(25);

pub fn is_loopback_url(url: &url::Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

pub fn service_base_url(value: &str) -> Result<url::Url, String> {
    let value = value.trim().trim_end_matches('/');
    let url = url::Url::parse(value).map_err(|_| "API 地址无效；请填写完整 Base URL。")?;
    let local = is_loopback_url(&url);
    if (url.scheme() != "https" && !(url.scheme() == "http" && local))
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "地址须为不含密码、查询参数或片段的 HTTPS Base URL；本机服务可用 HTTP。".into(),
        );
    }
    Ok(url)
}

pub struct Response {
    pub status: u32,
    pub body: Vec<u8>,
    pub content_type: String,
    pub location: Option<String>,
    pub www_authenticate: Option<String>,
}

impl Response {
    pub fn is_json(&self) -> bool {
        self.content_type
            .to_ascii_lowercase()
            .contains("application/json")
    }
}

fn fallback_runtime() -> Result<&'static tokio::runtime::Runtime, String> {
    static RUNTIME: OnceLock<Result<tokio::runtime::Runtime, String>> = OnceLock::new();
    let result = RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .thread_name("pdfreader-http-test")
            .enable_all()
            .build()
            .map_err(|_| "无法初始化网络运行时。".to_string())
    });
    match result {
        Ok(rt) => Ok(rt),
        Err(err) => Err(err.clone()),
    }
}

/// 优先复用当前 Tauri/Tokio 运行时（在 `spawn_blocking` 线程中免创建第二套线程池），
/// 仅在独立同步测试环境下回退至惰性创建的单线程运行时。
fn block_on_http<T, F: std::future::Future<Output = Result<T, String>>>(
    future: F,
) -> Result<T, String> {
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.block_on(future)
    } else {
        fallback_runtime()?.block_on(future)
    }
}

fn build_client(no_proxy: bool) -> Result<Client, String> {
    let mut builder = Client::builder()
        .tls_backend_native()
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(15))
        .user_agent(USER_AGENT)
        .gzip(true)
        .deflate(true)
        .brotli(true);
    if no_proxy {
        builder = builder.no_proxy();
    }
    builder
        .build()
        .map_err(|_| "无法初始化 HTTP 客户端；请检查系统 TLS 配置。".into())
}

fn client_for(url: &url::Url) -> Result<&'static Client, String> {
    if is_loopback_url(url) {
        static LOOPBACK: OnceLock<Result<Client, String>> = OnceLock::new();
        match LOOPBACK.get_or_init(|| build_client(true)) {
            Ok(client) => Ok(client),
            Err(err) => Err(err.clone()),
        }
    } else {
        static PUBLIC: OnceLock<Result<Client, String>> = OnceLock::new();
        match PUBLIC.get_or_init(|| build_client(false)) {
            Ok(client) => Ok(client),
            Err(err) => Err(err.clone()),
        }
    }
}

fn map_reqwest_error(error: &reqwest::Error) -> String {
    if error.is_timeout() {
        "请求超时；可手动重试。".into()
    } else if error.is_decode() {
        "响应内容解压或编码失败；请检查服务端配置或代理。".into()
    } else if error.is_connect() {
        "网络或 TLS 连接失败；请检查服务地址、网络及系统代理。".into()
    } else {
        "网络请求失败；请检查地址、网络及系统代理。".into()
    }
}

fn header_str(headers: &HeaderMap, name: HeaderName) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
}

async fn wait_cancelled(cancel: &AtomicBool) {
    loop {
        if cancel.load(Ordering::SeqCst) {
            return;
        }
        tokio::time::sleep(CANCEL_POLL_INTERVAL).await;
    }
}

async fn race<T, F>(future: F, cancel: &AtomicBool, deadline: Instant) -> Result<T, String>
where
    F: std::future::Future<Output = T>,
{
    if cancel.load(Ordering::SeqCst) {
        return Err("已取消请求。".into());
    }
    let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
        return Err("请求超时；可手动重试。".into());
    };
    tokio::select! {
        biased;
        _ = wait_cancelled(cancel) => Err("已取消请求。".into()),
        _ = tokio::time::sleep(remaining) => Err("请求超时；可手动重试。".into()),
        output = future => Ok(output),
    }
}

/// 在喂入 `eventsource-stream` 之前处理三类兼容细节：
/// 1. 剥离流首部 UTF-8 BOM（规避 `eventsource-stream 0.2.3` 对 3 字节 BOM 切片越界）；
/// 2. 限制总接收字节数不超过 `limit`；
/// 3. 若服务端未发末尾空行便正常关闭连接，自动补齐 `\n\n` 刷新尾事件。
struct BoundedSseByteStream<S> {
    inner: Pin<Box<S>>,
    limit: usize,
    received: usize,
    bom_checked: bool,
    bom_buf: Vec<u8>,
    last_two: [u8; 2],
    has_payload: bool,
    eof_flushed: bool,
}

impl<S> BoundedSseByteStream<S> {
    fn new(inner: S, limit: usize) -> Self {
        Self {
            inner: Box::pin(inner),
            limit,
            received: 0,
            bom_checked: false,
            bom_buf: Vec::with_capacity(3),
            last_two: [0, 0],
            has_payload: false,
            eof_flushed: false,
        }
    }

    fn record_tail(&mut self, bytes: &[u8]) {
        for &b in bytes {
            self.last_two = [self.last_two[1], b];
        }
        if !bytes.is_empty() {
            self.has_payload = true;
        }
    }

    fn needs_trailing_blank_line(&self) -> bool {
        if !self.has_payload {
            return false;
        }
        !matches!(self.last_two, [b'\n', b'\n'] | [b'\r', b'\r'])
    }
}

impl<S, B> Stream for BoundedSseByteStream<S>
where
    S: Stream<Item = Result<B, reqwest::Error>>,
    B: AsRef<[u8]>,
{
    type Item = Result<Vec<u8>, String>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        loop {
            match self.inner.as_mut().poll_next(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Some(Err(err))) => return Poll::Ready(Some(Err(map_reqwest_error(&err)))),
                Poll::Ready(Some(Ok(chunk))) => {
                    let bytes = chunk.as_ref();
                    if bytes.is_empty() {
                        continue;
                    }
                    self.received = self.received.saturating_add(bytes.len());
                    if self.received > self.limit {
                        return Poll::Ready(Some(Err(
                            "响应超过 2 MiB 限制；请缩短选区。".into(),
                        )));
                    }
                    if !self.bom_checked {
                        self.bom_buf.extend_from_slice(bytes);
                        if self.bom_buf.len() < 3
                            && b"\xEF\xBB\xBF".starts_with(&self.bom_buf)
                        {
                            continue;
                        }
                        self.bom_checked = true;
                        let mut data = std::mem::take(&mut self.bom_buf);
                        if data.starts_with(b"\xEF\xBB\xBF") {
                            data.drain(..3);
                        }
                        if data.is_empty() {
                            continue;
                        }
                        self.record_tail(&data);
                        return Poll::Ready(Some(Ok(data)));
                    }
                    self.record_tail(bytes);
                    return Poll::Ready(Some(Ok(bytes.to_vec())));
                }
                Poll::Ready(None) => {
                    if !self.bom_checked && !self.bom_buf.is_empty() {
                        self.bom_checked = true;
                        let data = std::mem::take(&mut self.bom_buf);
                        self.record_tail(&data);
                        return Poll::Ready(Some(Ok(data)));
                    }
                    if !self.eof_flushed && self.needs_trailing_blank_line() {
                        self.eof_flushed = true;
                        return Poll::Ready(Some(Ok(b"\n\n".to_vec())));
                    }
                    return Poll::Ready(None);
                }
            }
        }
    }
}

enum StreamConsumer<'a> {
    None,
    Bytes(&'a mut dyn FnMut(&[u8]) -> Result<bool, String>),
    Sse(&'a mut dyn FnMut(&str, &str, &str) -> Result<bool, String>),
}

struct RequestOptions<'a> {
    url: &'a url::Url,
    auth: &'a str,
    secret: Option<&'a Secret>,
    region: Option<&'a str>,
    body: Option<Vec<u8>>,
    cancel: &'a AtomicBool,
    timeout: Duration,
    content_type: &'a str,
    accept: &'a str,
    consumer: StreamConsumer<'a>,
    download_limit: Option<usize>,
}

pub fn request(
    url: &url::Url,
    auth: &str,
    secret: Option<&Secret>,
    body: Option<Vec<u8>>,
    cancel: &AtomicBool,
    timeout: Duration,
) -> Result<Response, String> {
    request_with(RequestOptions {
        url,
        auth,
        secret,
        region: None,
        body,
        cancel,
        timeout,
        content_type: "application/json",
        accept: "application/json",
        consumer: StreamConsumer::None,
        download_limit: None,
    })
    .map(|(response, _)| response)
}

pub fn request_azure(
    url: &url::Url,
    secret: Option<&Secret>,
    region: Option<&str>,
    body: Option<Vec<u8>>,
    cancel: &AtomicBool,
    timeout: Duration,
) -> Result<Response, String> {
    request_with(RequestOptions {
        url,
        auth: "azure-key",
        secret,
        region,
        body,
        cancel,
        timeout,
        content_type: "application/json",
        accept: "application/json",
        consumer: StreamConsumer::None,
        download_limit: None,
    })
    .map(|(response, _)| response)
}

pub fn request_form(
    url: &url::Url,
    body: Vec<u8>,
    cancel: &AtomicBool,
    timeout: Duration,
) -> Result<Response, String> {
    request_with(RequestOptions {
        url,
        auth: "none",
        secret: None,
        region: None,
        body: Some(body),
        cancel,
        timeout,
        content_type: "application/x-www-form-urlencoded",
        accept: "application/json",
        consumer: StreamConsumer::None,
        download_limit: None,
    })
    .map(|(response, _)| response)
}

pub fn request_sse(
    url: &url::Url,
    auth: &str,
    secret: Option<&Secret>,
    body: Option<Vec<u8>>,
    cancel: &AtomicBool,
    timeout: Duration,
    on_event: &mut dyn FnMut(&str, &str, &str) -> Result<bool, String>,
) -> Result<Response, String> {
    request_with(RequestOptions {
        url,
        auth,
        secret,
        region: None,
        body,
        cancel,
        timeout,
        content_type: "application/json",
        accept: "text/event-stream",
        consumer: StreamConsumer::Sse(on_event),
        download_limit: None,
    })
    .map(|(response, _)| response)
}

pub fn request_ndjson(
    url: &url::Url,
    body: Vec<u8>,
    cancel: &AtomicBool,
    timeout: Duration,
    chunk: &mut dyn FnMut(&[u8]) -> Result<bool, String>,
) -> Result<Response, String> {
    request_with(RequestOptions {
        url,
        auth: "none",
        secret: None,
        region: None,
        body: Some(body),
        cancel,
        timeout,
        content_type: "application/json",
        accept: "application/x-ndjson",
        consumer: StreamConsumer::Bytes(chunk),
        download_limit: None,
    })
    .map(|(response, _)| response)
}

pub fn download(
    url: &url::Url,
    limit: usize,
    cancel: &AtomicBool,
    timeout: Duration,
    chunk: &mut dyn FnMut(&[u8]) -> Result<bool, String>,
) -> Result<(u32, Option<String>), String> {
    request_with(RequestOptions {
        url,
        auth: "none",
        secret: None,
        region: None,
        body: None,
        cancel,
        timeout,
        content_type: "application/octet-stream",
        accept: "application/octet-stream",
        consumer: StreamConsumer::Bytes(chunk),
        download_limit: Some(limit),
    })
    .map(|(response, redirect)| (response.status, redirect))
}

fn request_with(options: RequestOptions<'_>) -> Result<(Response, Option<String>), String> {
    let RequestOptions {
        url,
        auth,
        secret,
        region,
        body,
        cancel,
        timeout,
        content_type,
        accept,
        consumer,
        download_limit,
    } = options;
    if cancel.load(Ordering::SeqCst) {
        return Err("已取消请求。".into());
    }
    let body = body.unwrap_or_default();
    let method = if body.is_empty() {
        Method::GET
    } else {
        Method::POST
    };

    let mut headers = HeaderMap::new();
    headers.insert(
        ACCEPT,
        HeaderValue::from_str(accept).map_err(|_| "请求头 Accept 无效。")?,
    );
    // GET 无请求体时不发送 Content-Type，避免严格反向代理拒收返回 400。
    if !body.is_empty() {
        headers.insert(
            CONTENT_TYPE,
            HeaderValue::from_str(content_type).map_err(|_| "请求头 Content-Type 无效。")?,
        );
    }
    for (name, value) in crate::openai_compat::auth_headers(auth, secret)? {
        let header_name = HeaderName::from_bytes(name.as_bytes()).map_err(|_| "鉴权请求头无效。")?;
        let header_value = HeaderValue::from_str(&value).map_err(|_| "密钥包含无法放入请求头的字符。")?;
        headers.insert(header_name, header_value);
    }
    if let Some(region) = region {
        if auth != "azure-key"
            || region.is_empty()
            || region.len() > 40
            || !region
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        {
            return Err("Azure 资源区域无效。".into());
        }
        headers.insert(
            HeaderName::from_static("ocp-apim-subscription-region"),
            HeaderValue::from_str(region).map_err(|_| "Azure 资源区域无效。")?,
        );
    }

    let client = client_for(url)?;
    let deadline = Instant::now() + timeout;

    block_on_http(async move {
        let mut builder = client.request(method, url.clone()).headers(headers);
        if !body.is_empty() {
            builder = builder.body(body);
        }

        let response = race(builder.send(), cancel, deadline)
            .await?
            .map_err(|err| map_reqwest_error(&err))?;

        let status = response.status().as_u16() as u32;
        let response_content_type =
            header_str(response.headers(), CONTENT_TYPE).unwrap_or_default();
        let response_location = if (300..400).contains(&status) {
            header_str(response.headers(), LOCATION)
        } else {
            None
        };
        let response_www_auth = if status == 401 {
            header_str(response.headers(), WWW_AUTHENTICATE)
        } else {
            None
        };

        if download_limit.is_some() && status != 200 {
            let redirect = if matches!(status, 301 | 302 | 303 | 307 | 308) {
                Some(
                    response_location
                        .clone()
                        .ok_or_else(|| "安装包下载缺少有效的重定向地址。".to_string())?,
                )
            } else {
                None
            };
            return Ok((
                Response {
                    status,
                    body: Vec::new(),
                    content_type: response_content_type,
                    location: response_location,
                    www_authenticate: response_www_auth,
                },
                redirect,
            ));
        }

        let limit = download_limit.unwrap_or(MAX_RESPONSE);
        let limit_err = || {
            if download_limit.is_some() {
                "安装包大小超出发布记录。".to_string()
            } else {
                "响应超过 2 MiB 限制；请缩短选区。".to_string()
            }
        };

        // 当发起 SSE 流式请求但服务端忽略 stream=true 直接返回 JSON 时，转为缓冲正文供上层回退解析。
        let sse_json_fallback = accept == "text/event-stream"
            && response_content_type
                .to_ascii_lowercase()
                .contains("application/json");

        match consumer {
            StreamConsumer::Sse(on_event) if (200..300).contains(&status) && !sse_json_fallback => {
                let bounded = BoundedSseByteStream::new(response.bytes_stream(), limit);
                let mut events = bounded.eventsource();
                while let Some(item) = race(events.next(), cancel, deadline).await? {
                    let event = item.map_err(|err| match err {
                        EventStreamError::Utf8(_) => {
                            "流式响应含无效 UTF-8，未得到完整正文。".to_string()
                        }
                        EventStreamError::Parser(_) => {
                            "流式事件格式无效；当前内容未完成。".to_string()
                        }
                        EventStreamError::Transport(message) => message,
                    })?;
                    if on_event(&event.event, &event.id, &event.data)? {
                        break;
                    }
                }
                Ok((
                    Response {
                        status,
                        body: Vec::new(),
                        content_type: response_content_type,
                        location: response_location,
                        www_authenticate: response_www_auth,
                    },
                    None,
                ))
            }
            consumer => {
                let mut stream = response.bytes_stream();
                let mut bytes = Vec::new();
                let mut received = 0usize;
                let mut chunk_handler = match consumer {
                    StreamConsumer::Bytes(handler)
                        if (200..300).contains(&status) && !sse_json_fallback =>
                    {
                        Some(handler)
                    }
                    _ => None,
                };
                while let Some(item) = race(stream.next(), cancel, deadline).await? {
                    let chunk = item.map_err(|err| map_reqwest_error(&err))?;
                    if chunk.is_empty() {
                        continue;
                    }
                    received = received.saturating_add(chunk.len());
                    if received > limit {
                        return Err(limit_err());
                    }
                    if let Some(handler) = chunk_handler.as_deref_mut() {
                        if handler(&chunk)? {
                            break;
                        }
                    } else {
                        bytes.extend_from_slice(&chunk);
                    }
                }
                Ok((
                    Response {
                        status,
                        body: bytes,
                        content_type: response_content_type,
                        location: response_location,
                        www_authenticate: response_www_auth,
                    },
                    None,
                ))
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{write::GzEncoder, Compression};
    use std::{
        io::{Read, Write},
        net::{TcpListener, TcpStream},
        sync::Arc,
        thread,
    };

    fn read_fixture_request(socket: &mut TcpStream, body: &[u8]) -> String {
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut data = Vec::new();
        let mut buffer = [0; 4096];
        loop {
            let length = socket.read(&mut buffer).unwrap();
            assert!(length > 0, "request ended before the fixture body");
            data.extend_from_slice(&buffer[..length]);
            if let Some(end) = data.windows(4).position(|bytes| bytes == b"\r\n\r\n") {
                if data.len() >= end + 4 + body.len() {
                    assert_eq!(&data[end + 4..], body);
                    return String::from_utf8(data).unwrap();
                }
            }
            assert!(data.len() < 8192, "unexpectedly large fixture request");
        }
    }

    #[test]
    fn service_base_url_enforces_https_or_loopback_and_rejects_credentials_or_queries() {
        assert!(service_base_url("https://api.example.com/v1/").is_ok());
        assert!(service_base_url("http://127.0.0.1:11434").is_ok());
        assert!(service_base_url("http://localhost:11434/v1").is_ok());
        assert!(service_base_url("http://[::1]:11434/v1").is_ok());
        for bad in [
            "http://example.com/v1",
            "https://user:pass@example.com/v1",
            "https://example.com/v1?token=1",
            "https://example.com/v1#frag",
        ] {
            assert!(service_base_url(bad).is_err(), "should reject {bad}");
        }
    }

    #[test]
    fn race_honors_cancellation_and_deadline_immediately() {
        let rt = fallback_runtime().unwrap();
        let cancel = AtomicBool::new(true);
        let err = rt
            .block_on(race(
                std::future::pending::<()>(),
                &cancel,
                Instant::now() + Duration::from_secs(5),
            ))
            .unwrap_err();
        assert!(err.contains("取消"));

        let active = AtomicBool::new(false);
        let err = rt
            .block_on(race(
                std::future::pending::<()>(),
                &active,
                Instant::now(),
            ))
            .unwrap_err();
        assert!(err.contains("超时"));
    }

    #[test]
    #[ignore = "Requires Windows loopback networking outside the agent sandbox"]
    fn native_http_sends_one_auth_header_and_decodes_chunked_utf8() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let headers = read_fixture_request(&mut socket, b"{}").to_ascii_lowercase();
            assert!(headers.starts_with("post /v1/chat/completions"));
            assert!(headers.contains("api-key: dummy-test-key"));
            assert!(!headers.contains("authorization:"));
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n")
                .unwrap();
            let bytes = "中文 response".as_bytes();
            for part in bytes.chunks(2) {
                socket
                    .write_all(format!("{:X}\r\n", part.len()).as_bytes())
                    .unwrap();
                socket.write_all(part).unwrap();
                socket.write_all(b"\r\n").unwrap();
            }
            socket.write_all(b"0\r\n\r\n").unwrap();
        });
        let url = url::Url::parse(&format!("http://{address}/v1/chat/completions")).unwrap();
        let response = request(
            &url,
            "api-key",
            Some(&Secret(b"dummy-test-key".to_vec())),
            Some(b"{}".to_vec()),
            &AtomicBool::new(false),
            Duration::from_secs(5),
        )
        .unwrap();
        assert_eq!(response.status, 200);
        assert_eq!(String::from_utf8(response.body).unwrap(), "中文 response");
        server.join().unwrap();
    }

    #[test]
    #[ignore = "Requires Windows loopback networking outside the agent sandbox"]
    fn native_http_sends_azure_resource_headers_and_blocks_redirects() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let req = read_fixture_request(&mut socket, b"[]").to_ascii_lowercase();
            assert!(req.starts_with(
                "post /translator/text/v3.0/translate?api-version=3.0&to=zh-hant http/1.1\r\n"
            ));
            assert_eq!(req.matches("ocp-apim-subscription-key: dummy-azure\r\n").count(), 1);
            assert_eq!(req.matches("ocp-apim-subscription-region: eastasia\r\n").count(), 1);
            assert!(!req.contains("authorization:"));
            socket
                .write_all(b"HTTP/1.1 307 Temporary Redirect\r\nLocation: /other\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                .unwrap();
        });
        let url = url::Url::parse(&format!(
            "http://{address}/translator/text/v3.0/translate?api-version=3.0&to=zh-Hant"
        ))
        .unwrap();
        let secret = Secret::from_key("dummy-azure".into()).unwrap();
        let response = request_azure(
            &url,
            Some(&secret),
            Some("eastasia"),
            Some(b"[]".to_vec()),
            &AtomicBool::new(false),
            Duration::from_secs(5),
        )
        .unwrap();
        assert_eq!(response.status, 307);
        assert_eq!(response.location.as_deref(), Some("/other"));
        server.join().unwrap();
    }

    #[test]
    #[ignore = "Requires Windows loopback networking outside the agent sandbox"]
    fn native_http_cancel_and_deadline_stop_waiting_for_headers() {
        for should_cancel in [true, false] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let server = thread::spawn(move || {
                let (_socket, _) = listener.accept().unwrap();
                thread::sleep(Duration::from_millis(500));
            });
            let cancel = Arc::new(AtomicBool::new(false));
            let flag = cancel.clone();
            if should_cancel {
                thread::spawn(move || {
                    thread::sleep(Duration::from_millis(100));
                    flag.store(true, Ordering::SeqCst);
                });
            }
            let start = Instant::now();
            let result = request(
                &url::Url::parse(&format!("http://{address}/v1/models")).unwrap(),
                "none",
                None,
                None,
                &cancel,
                Duration::from_millis(220),
            );
            assert!(result
                .err()
                .unwrap()
                .contains(if should_cancel { "取消" } else { "超时" }));
            assert!(start.elapsed() < Duration::from_millis(450));
            server.join().unwrap();
        }
    }

    #[test]
    #[ignore = "Requires Windows loopback networking outside the agent sandbox"]
    fn native_http_decompresses_gzip_json_responses() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let plain = r#"{"choices":[{"finish_reason":"stop","message":{"content":"压缩译文"}}]}"#;
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(plain.as_bytes()).unwrap();
        let compressed = encoder.finish().unwrap();
        let compressed_for_server = compressed.clone();
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let req = read_fixture_request(&mut socket, b"{}").to_ascii_lowercase();
            assert!(req.contains("accept-encoding:") && req.contains("gzip"));
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Encoding: gzip\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                compressed_for_server.len()
            );
            socket.write_all(header.as_bytes()).unwrap();
            socket.write_all(&compressed_for_server).unwrap();
        });
        let url = url::Url::parse(&format!("http://{address}/v1/chat/completions")).unwrap();
        let response = request(
            &url,
            "none",
            None,
            Some(b"{}".to_vec()),
            &AtomicBool::new(false),
            Duration::from_secs(5),
        )
        .unwrap();
        assert_eq!(response.status, 200);
        assert_eq!(String::from_utf8(response.body).unwrap(), plain);
        server.join().unwrap();
    }

    #[test]
    #[ignore = "Requires Windows loopback networking outside the agent sandbox"]
    fn native_sse_stream_decodes_bom_split_events_missing_choices_and_eof_flush() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            read_fixture_request(&mut socket, b"{}");
            let mut response = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n".to_vec();
            let stream = concat!(
                "\u{feff}: ping\r\n\r\n",
                "id: 1\r\ndata: {\"choices\":[{\"delta\":{\"reasoning_content\":\"思考\"}}]}\r\n\r\n",
                "data: {\"choices\":[{\"delta\":{\"content\":\"中文 $x$\"}}]}\r\n\r\n",
                "data: {\"usage\":{\"total_tokens\":9}}\r\n\r\n",
                "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"STOP\"}]}"
            );
            for &byte in stream.as_bytes() {
                response.extend_from_slice(&[b'1', b'\r', b'\n', byte, b'\r', b'\n']);
            }
            response.extend_from_slice(b"0\r\n\r\n");
            socket.write_all(&response).unwrap();
        });
        let mut parser = crate::sse::Completion::default();
        let output = request_sse(
            &url::Url::parse(&format!("http://{address}/chat/completions")).unwrap(),
            "none",
            None,
            Some(b"{}".to_vec()),
            &AtomicBool::new(false),
            Duration::from_secs(5),
            &mut |event, id, data| {
                parser.push_event(event, (!id.is_empty()).then_some(id), data)?;
                Ok(parser.is_done())
            },
        )
        .unwrap();
        assert_eq!(output.status, 200);
        assert!(output.body.is_empty());
        assert_eq!(parser.text, "中文 $x$");
        assert_eq!(parser.reasoning, "思考");
        assert_eq!(parser.complete().unwrap()["usage"]["total_tokens"], 9);
        assert!(parser.confirm_chat().is_ok());
        server.join().unwrap();
    }

    #[test]
    #[ignore = "Requires Windows loopback networking outside the agent sandbox"]
    fn native_sse_falls_back_to_buffered_json_when_gateway_ignores_stream() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let json_body =
            r#"{"model":"mock","choices":[{"finish_reason":"stop","message":{"content":"JSON 回退"}}]}"#;
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            read_fixture_request(&mut socket, b"{}");
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                json_body.len(),
                json_body
            );
            socket.write_all(response.as_bytes()).unwrap();
        });
        let mut called = false;
        let output = request_sse(
            &url::Url::parse(&format!("http://{address}/v1/chat/completions")).unwrap(),
            "none",
            None,
            Some(b"{}".to_vec()),
            &AtomicBool::new(false),
            Duration::from_secs(5),
            &mut |_, _, _| {
                called = true;
                Ok(false)
            },
        )
        .unwrap();
        assert!(!called);
        assert!(output.is_json());
        assert_eq!(String::from_utf8(output.body).unwrap(), json_body);
        server.join().unwrap();
    }

    #[test]
    #[ignore = "Requires Windows loopback networking outside the agent sandbox"]
    fn native_http_captures_www_authenticate_for_401_diagnosis_without_leaking_body() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let body = r#"{"error":{"message":"Missing Authorization header; raw-secret-value"}}"#;
        let server = thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            read_fixture_request(&mut socket, b"{}");
            let response = format!(
                "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nWWW-Authenticate: Bearer realm=\"api\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            socket.write_all(response.as_bytes()).unwrap();
        });
        let url = url::Url::parse(&format!("http://{address}/v1/chat/completions")).unwrap();
        let response = request(
            &url,
            "api-key",
            Some(&Secret(b"dummy-key".to_vec())),
            Some(b"{}".to_vec()),
            &AtomicBool::new(false),
            Duration::from_secs(5),
        )
        .unwrap();
        assert_eq!(response.status, 401);
        assert!(response
            .www_authenticate
            .as_deref()
            .is_some_and(|v| v.contains("Bearer")));
        let err = crate::openai_compat::check_http_response_for_auth(
            Some(&url),
            Some("api-key"),
            &response,
        )
        .unwrap_err();
        assert!(err.contains("鉴权方式") || err.contains("请求头"));
        assert!(!err.contains("raw-secret-value"));
        server.join().unwrap();
    }
}
