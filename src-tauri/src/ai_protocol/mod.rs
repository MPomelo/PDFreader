mod anthropic;
mod ollama;
mod openai;
mod reasoning;
mod responses;

use crate::{
    ai_http,
    ai_registry::{normalize_provider_base_url, AiProtocol, AiProvider},
    chat, chatgpt, openai_compat,
    secrets::Secret,
    sse::Completion,
    translation_protocol as dedicated,
};
use serde_json::Value;
use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

pub use anthropic::{anthropic_endpoint, build_anthropic_body};
pub(crate) use anthropic::AnthropicSseParser;
pub use ollama::build_ollama_body;
pub use openai::build_openai_compatible_body;
pub(crate) use openai::model_uses_max_completion_tokens;
pub use reasoning::{chat_max_tokens, ReasoningEffort};
pub use responses::build_openai_responses_body;
pub(crate) use responses::ResponsesSseParser;

use anthropic::parse_anthropic_json;
use ollama::OllamaNdjsonParser;
use openai::parse_openai_compatible_json;
use responses::parse_responses_json;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MessageRole {
    User,
    Assistant,
}

#[derive(Clone, Debug)]
pub struct ProtocolMessage {
    pub role: MessageRole,
    pub content: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RequestPurpose {
    Chat,
    Translation,
}

pub struct ProtocolRequest<'a> {
    pub provider: &'a AiProvider,
    pub model: &'a str,
    pub system_prompt: &'a str,
    pub messages: &'a [ProtocolMessage],
    pub max_tokens: Option<u32>,
    pub purpose: RequestPurpose,
    pub streaming: bool,
    pub reasoning_effort: Option<ReasoningEffort>,
    pub chatgpt_supported_efforts: Option<&'a [ReasoningEffort]>,
}

#[derive(Clone, Debug, Default)]
pub struct ProtocolOutput {
    pub text: String,
    pub reasoning: String,
    pub model: String,
    pub usage: Value,
}

#[derive(Clone, Copy, Debug)]
pub struct StreamDelta<'a> {
    pub text: &'a str,
    pub reasoning: &'a str,
}


pub fn resolve_streaming(
    provider: &AiProvider,
    base: &url::Url,
    model: &str,
    requested_streaming: bool,
) -> bool {
    if provider.protocol.is_dedicated_translation() {
        return false;
    }
    if matches!(provider.protocol, AiProtocol::Ollama | AiProtocol::ChatgptOauth) {
        return true;
    }
    if provider.protocol == AiProtocol::OpenaiCompatible
        && dedicated::bailian_requires_stream(base, model)
    {
        return true;
    }
    let force_non_streaming = provider
        .compatibility
        .as_ref()
        .and_then(|c| c.force_non_streaming)
        .unwrap_or(false);
    if force_non_streaming {
        return false;
    }
    provider.streaming && requested_streaming
}


pub fn execute(
    req: &ProtocolRequest<'_>,
    secret: Option<&Secret>,
    cancel: &AtomicBool,
    timeout: Duration,
    on_delta: &mut dyn FnMut(StreamDelta<'_>) -> Result<(), String>,
) -> Result<ProtocolOutput, String> {
    if cancel.load(Ordering::SeqCst) {
        return Err("已取消请求。".into());
    }
    let base = normalize_provider_base_url(req.provider.protocol, &req.provider.base_url)?;
    let model = req.model.trim();
    if model.is_empty() || model.len() > 256 {
        return Err("请先选择或填写有效的模型名称。".into());
    }
    let auth = req.provider.auth.as_str();
    let streaming = resolve_streaming(req.provider, &base, model, req.streaming);

    match req.provider.protocol {
        AiProtocol::OpenaiCompatible => {
            let url = openai_compat::endpoint_url(&base, "chat/completions")?;
            let body = build_openai_compatible_body(req, &base, streaming);
            let payload = serde_json::to_vec(&body).map_err(|_| "无法生成请求内容。")?;

            if !streaming {
                let response =
                    ai_http::request(&url, auth, secret, Some(payload), cancel, timeout)?;
                if cancel.load(Ordering::SeqCst) {
                    return Err("已取消请求。".into());
                }
                openai_compat::check_http_response_for_auth(Some(&url), Some(auth), &response)?;
                return parse_openai_compatible_json(&response.body, model, req.purpose);
            }

            let mut parser = Completion::default();
            let response = ai_http::request_sse(
                &url,
                auth,
                secret,
                Some(payload),
                cancel,
                timeout,
                &mut |event, id, data| {
                    let delta = parser.push_event(event, (!id.is_empty()).then_some(id), data)?;
                    if cancel.load(Ordering::SeqCst) {
                        return Err("已取消请求。".into());
                    }
                    if !delta.content.is_empty() || !delta.reasoning.is_empty() {
                        on_delta(StreamDelta {
                            text: &delta.content,
                            reasoning: &delta.reasoning,
                        })?;
                    }
                    Ok(parser.is_done())
                },
            )?;
            if cancel.load(Ordering::SeqCst) {
                return Err("已取消请求。".into());
            }
            openai_compat::check_http_response_for_auth(Some(&url), Some(auth), &response)?;
            // 网关忽略 stream=true 返回 JSON 时自动回退为非流式解析
            if response.is_json() && !response.body.is_empty() {
                return parse_openai_compatible_json(&response.body, model, req.purpose);
            }
            if req.purpose == RequestPurpose::Translation {
                parser.complete()?;
            } else {
                parser.confirm_chat()?;
            }
            Ok(ProtocolOutput {
                text: parser.text,
                reasoning: parser.reasoning,
                model: if parser.model.is_empty() {
                    model.to_owned()
                } else {
                    parser.model
                },
                usage: parser
                    .usage
                    .as_ref()
                    .map_or(Value::Null, openai_compat::normalize_usage),
            })
        }
        AiProtocol::OpenaiResponses | AiProtocol::ChatgptOauth => {
            let is_chatgpt = req.provider.protocol == AiProtocol::ChatgptOauth;
            let streaming = if is_chatgpt { true } else { streaming };
            let auth = if is_chatgpt { "bearer" } else { auth };
            let url = openai_compat::endpoint_url(&base, "responses")?;
            let body = build_openai_responses_body(req, &base, streaming);
            let payload = serde_json::to_vec(&body).map_err(|_| "无法生成 Responses 请求。")?;

            if !streaming {
                let response =
                    ai_http::request(&url, auth, secret, Some(payload), cancel, timeout)?;
                if cancel.load(Ordering::SeqCst) {
                    return Err("已取消请求。".into());
                }
                openai_compat::check_http_response_for_auth(Some(&url), Some(auth), &response)?;
                return parse_responses_json(&response.body, model);
            }

            let mut parser = ResponsesSseParser::new(is_chatgpt);
            let response = ai_http::request_sse(
                &url,
                auth,
                secret,
                Some(payload),
                cancel,
                timeout,
                &mut |event, _id, data| {
                    let (dt, dr) = parser.push_event(event, data)?;
                    if cancel.load(Ordering::SeqCst) {
                        return Err("已取消请求。".into());
                    }
                    if !dt.is_empty() || !dr.is_empty() {
                        on_delta(StreamDelta {
                            text: &dt,
                            reasoning: &dr,
                        })?;
                    }
                    Ok(parser.done)
                },
            )?;
            if cancel.load(Ordering::SeqCst) {
                return Err("已取消请求。".into());
            }
            if is_chatgpt && !(200..300).contains(&response.status) {
                let value: Value = serde_json::from_slice(&response.body).unwrap_or_default();
                return Err(chatgpt::response_error(
                    response.status,
                    value["error"]["code"].as_str(),
                ));
            }
            openai_compat::check_http_response_for_auth(Some(&url), Some(auth), &response)?;
            if response.is_json() && !response.body.is_empty() {
                return parse_responses_json(&response.body, model);
            }
            parser.finish(model)
        }
        AiProtocol::Anthropic => {
            let url = anthropic_endpoint(&base, "messages")?;
            let body = build_anthropic_body(req, &base, streaming);
            let payload = serde_json::to_vec(&body).map_err(|_| "无法生成 Anthropic 请求。")?;

            if !streaming {
                let response =
                    ai_http::request(&url, auth, secret, Some(payload), cancel, timeout)?;
                if cancel.load(Ordering::SeqCst) {
                    return Err("已取消请求。".into());
                }
                if response.status == 529 {
                    return Err("529：Anthropic 服务过载，可稍后手动重试。".into());
                }
                openai_compat::check_http_response_for_auth(Some(&url), Some(auth), &response)?;
                return parse_anthropic_json(&response.body, model, req.purpose);
            }

            let mut parser = AnthropicSseParser::default();
            let response = ai_http::request_sse(
                &url,
                auth,
                secret,
                Some(payload),
                cancel,
                timeout,
                &mut |event, _id, data| {
                    let (dt, dr) = parser.push_event(event, data)?;
                    if cancel.load(Ordering::SeqCst) {
                        return Err("已取消请求。".into());
                    }
                    if !dt.is_empty() || !dr.is_empty() {
                        on_delta(StreamDelta {
                            text: &dt,
                            reasoning: &dr,
                        })?;
                    }
                    Ok(parser.done)
                },
            )?;
            if cancel.load(Ordering::SeqCst) {
                return Err("已取消请求。".into());
            }
            if response.status == 529 {
                return Err("529：Anthropic 服务过载，可稍后手动重试。".into());
            }
            openai_compat::check_http_response_for_auth(Some(&url), Some(auth), &response)?;
            if response.is_json() && !response.body.is_empty() {
                return parse_anthropic_json(&response.body, model, req.purpose);
            }
            parser.finish(model, req.purpose)
        }
        AiProtocol::Ollama => {
            let tags_url = openai_compat::endpoint_url(&base, "api/tags")?;
            let tags_resp = ai_http::request(
                &tags_url,
                "none",
                None,
                None,
                cancel,
                timeout.min(Duration::from_secs(8)),
            )
            .map_err(|_| {
                if cancel.load(Ordering::SeqCst) {
                    "已取消请求。"
                } else {
                    "无法连接本机 Ollama。请确认 Ollama 已启动，端口填写正确。"
                }
            })?;
            if tags_resp.status != 200 {
                return Err(format!("Ollama 检测返回 HTTP {}。", tags_resp.status));
            }
            let local_models = chat::local_ollama_models(&tags_resp.body)?;
            let with_latest = format!("{model}:latest");
            let exact_model = local_models
                .iter()
                .find(|m| *m == model)
                .or_else(|| local_models.iter().find(|m| *m == &with_latest))
                .cloned()
                .ok_or("请选择已下载的 Ollama 本地模型，云模型不可用于此配置。")?;

            let chat_url = openai_compat::endpoint_url(&base, "api/chat")?;
            let body = build_ollama_body(req, &base, &exact_model);
            let payload = serde_json::to_vec(&body).map_err(|_| "无法生成 Ollama 请求。")?;

            let mut parser = OllamaNdjsonParser::default();
            let response = ai_http::request_ndjson(
                &chat_url,
                payload,
                cancel,
                timeout,
                &mut |bytes| {
                    let (dt, dr) = parser.push(bytes)?;
                    if cancel.load(Ordering::SeqCst) {
                        return Err("已取消请求。".into());
                    }
                    if !dt.is_empty() || !dr.is_empty() {
                        on_delta(StreamDelta {
                            text: &dt,
                            reasoning: &dr,
                        })?;
                    }
                    Ok(parser.done)
                },
            )?;
            if cancel.load(Ordering::SeqCst) {
                return Err("已取消请求。".into());
            }
            if !(200..300).contains(&response.status) {
                return Err(format!(
                    "Ollama 返回 HTTP {}。请检查本地模型和本机内存。",
                    response.status
                ));
            }
            parser.finish(&exact_model)
        }
        _ => Err("专用翻译协议不支持此通用 LLM 调用入口。".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai_registry::{AiModelEntry, AiProviderCompatibility, AuthMode, SystemRoleMode, TokenParam};
    use std::{
        io::{Read, Write},
        net::{TcpListener, TcpStream},
        thread,
    };

    fn make_provider(protocol: AiProtocol, base_url: &str, auth: AuthMode) -> AiProvider {
        AiProvider {
            id: "test-provider".into(),
            name: "Test".into(),
            preset_id: None,
            protocol,
            base_url: base_url.into(),
            auth,
            enabled: true,
            streaming: true,
            models: Vec::new(),
            compatibility: None,
            specialized: None,
        }
    }

    fn read_http_request(socket: &mut TcpStream) -> (String, Value) {
        socket
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut data = Vec::new();
        let mut buf = [0u8; 4096];
        let mut header_end = None;
        let mut content_len = 0usize;
        loop {
            let n = socket.read(&mut buf).unwrap();
            assert!(n > 0, "unexpected EOF reading request");
            data.extend_from_slice(&buf[..n]);
            if header_end.is_none() {
                if let Some(pos) = data.windows(4).position(|w| w == b"\r\n\r\n") {
                    header_end = Some(pos + 4);
                    let headers_text = String::from_utf8_lossy(&data[..pos]).to_ascii_lowercase();
                    for line in headers_text.lines() {
                        if let Some(v) = line.strip_prefix("content-length:") {
                            content_len = v.trim().parse().unwrap_or(0);
                        }
                    }
                }
            }
            if let Some(end) = header_end {
                if data.len() >= end + content_len {
                    let headers_text = String::from_utf8(data[..end].to_vec()).unwrap();
                    let body = if content_len == 0 {
                        Value::Null
                    } else {
                        serde_json::from_slice(&data[end..end + content_len]).unwrap()
                    };
                    return (headers_text, body);
                }
            }
        }
    }

    #[test]
    fn builds_system_role_modes_mimo_translation_and_custom_anthropic_endpoints() {
        // 1. merge-into-user 消除 system 角色
        let mut relay = make_provider(
            AiProtocol::OpenaiCompatible,
            "https://relay.custom.test/v1",
            AuthMode::Bearer,
        );
        relay.compatibility = Some(AiProviderCompatibility {
            system_role_mode: Some(SystemRoleMode::MergeIntoUser),
            disable_thinking_on_translate: None,
            force_non_streaming: None,
        });
        let base = url::Url::parse(&relay.base_url).unwrap();
        let msgs = [ProtocolMessage {
            role: MessageRole::User,
            content: "What is this?".into(),
        }];
        let req = ProtocolRequest {
            provider: &relay,
            model: "custom-model",
            system_prompt: "SYS_RULES",
            messages: &msgs,
            max_tokens: None,
            purpose: RequestPurpose::Chat,
            streaming: true,
            reasoning_effort: None,
            chatgpt_supported_efforts: None,
        };
        let body = build_openai_compatible_body(&req, &base, true);
        assert_eq!(body["messages"].as_array().unwrap().len(), 1);
        assert_eq!(body["messages"][0]["role"], "user");
        assert_eq!(body["messages"][0]["content"], "SYS_RULES\n\nWhat is this?");

        // 2. developer 角色模式
        relay.compatibility.as_mut().unwrap().system_role_mode = Some(SystemRoleMode::Developer);
        let dev_req = ProtocolRequest {
            provider: &relay,
            model: "custom-model",
            system_prompt: "SYS_RULES",
            messages: &msgs,
            max_tokens: None,
            purpose: RequestPurpose::Chat,
            streaming: true,
            reasoning_effort: None,
            chatgpt_supported_efforts: None,
        };
        let dev_body = build_openai_compatible_body(&dev_req, &base, true);
        assert_eq!(dev_body["messages"][0]["role"], "developer");

        // 3. MiMo 翻译自动使用 max_completion_tokens + thinking.disabled
        let mut mimo = make_provider(
            AiProtocol::OpenaiCompatible,
            "https://api.xiaomimimo.com/v1",
            AuthMode::ApiKey,
        );
        mimo.models.push(AiModelEntry {
            id: "mimo-v2.6-flash".into(),
            label: None,
            enabled: true,
            for_chat: true,
            for_translation: true,
            reasoning: None,
            token_param: Some(TokenParam::MaxCompletionTokens),
        });
        let mimo_base = url::Url::parse(&mimo.base_url).unwrap();
        let mimo_req = ProtocolRequest {
            provider: &mimo,
            model: "mimo-v2.6-flash",
            system_prompt: "Translate to Chinese",
            messages: &msgs,
            max_tokens: Some(4096),
            purpose: RequestPurpose::Translation,
            streaming: true,
            reasoning_effort: None,
            chatgpt_supported_efforts: None,
        };
        let mimo_body = build_openai_compatible_body(&mimo_req, &mimo_base, true);
        assert_eq!(mimo_body["max_completion_tokens"], 4096);
        assert!(mimo_body.get("max_tokens").is_none());
        assert_eq!(mimo_body["thinking"]["type"], "disabled");

        // 4. Anthropic 自定义地址兼容有/无 /v1 后缀
        let official = url::Url::parse("https://api.anthropic.com").unwrap();
        assert_eq!(
            anthropic_endpoint(&official, "messages").unwrap().as_str(),
            "https://api.anthropic.com/v1/messages"
        );
        let relay_v1 = url::Url::parse("https://claude-proxy.custom.test/proxy/v1").unwrap();
        assert_eq!(
            anthropic_endpoint(&relay_v1, "messages").unwrap().as_str(),
            "https://claude-proxy.custom.test/proxy/v1/messages"
        );
    }

    #[test]
    #[ignore = "Requires Windows loopback networking outside the agent sandbox"]
    fn mock_server_verifies_openai_compat_standard_done_only_json_fallback_and_merge_into_user() {
        let msgs = [ProtocolMessage {
            role: MessageRole::User,
            content: "Hello".into(),
        }];
        let secret = Secret::from_key("dummy-key".into()).unwrap();

        // 场景 1: 标准 SSE（reasoning + content + finish_reason=stop + [DONE]）+ merge-into-user
        {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let server = thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                let (headers, body) = read_http_request(&mut socket);
                assert!(headers.to_ascii_lowercase().contains("authorization: bearer dummy-key"));
                assert_eq!(body["messages"].as_array().unwrap().len(), 1);
                assert_eq!(body["messages"][0]["role"], "user");
                assert!(body["messages"][0]["content"]
                    .as_str()
                    .unwrap()
                    .starts_with("SYS\n\nHello"));
                let sse = concat!(
                    "data: {\"model\":\"m-actual\",\"choices\":[{\"delta\":{\"reasoning_content\":\"思考中\"}}]}\n\n",
                    "data: {\"choices\":[{\"delta\":{\"content\":\"你好\"}}]}\n\n",
                    "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":5,\"completion_tokens\":3}}\n\n",
                    "data: [DONE]\n\n"
                );
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    sse.len(),
                    sse
                );
                socket.write_all(resp.as_bytes()).unwrap();
            });
            let mut provider = make_provider(
                AiProtocol::OpenaiCompatible,
                &format!("http://{addr}/v1"),
                AuthMode::Bearer,
            );
            provider.compatibility = Some(AiProviderCompatibility {
                system_role_mode: Some(SystemRoleMode::MergeIntoUser),
                ..Default::default()
            });
            let req = ProtocolRequest {
                provider: &provider,
                model: "m-req",
                system_prompt: "SYS",
                messages: &msgs,
                max_tokens: None,
                purpose: RequestPurpose::Chat,
                streaming: true,
                reasoning_effort: None,
                chatgpt_supported_efforts: None,
            };
            let mut streamed_text = String::new();
            let mut streamed_reasoning = String::new();
            let out = execute(
                &req,
                Some(&secret),
                &AtomicBool::new(false),
                Duration::from_secs(5),
                &mut |d| {
                    streamed_text.push_str(d.text);
                    streamed_reasoning.push_str(d.reasoning);
                    Ok(())
                },
            )
            .unwrap();
            assert_eq!(out.text, "你好");
            assert_eq!(out.reasoning, "思考中");
            assert_eq!(streamed_text, "你好");
            assert_eq!(streamed_reasoning, "思考中");
            assert_eq!(out.model, "m-actual");
            assert_eq!(out.usage["output_tokens"], 3);
            server.join().unwrap();
        }

        // 场景 2: 仅 [DONE]（无 finish_reason）
        {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let server = thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                read_http_request(&mut socket);
                let sse = "data: {\"choices\":[{\"delta\":{\"content\":\"OK-DONE\"}}]}\n\ndata: [DONE]\n\n";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    sse.len(),
                    sse
                );
                socket.write_all(resp.as_bytes()).unwrap();
            });
            let provider = make_provider(
                AiProtocol::OpenaiCompatible,
                &format!("http://{addr}/v1"),
                AuthMode::Bearer,
            );
            let req = ProtocolRequest {
                provider: &provider,
                model: "m-req",
                system_prompt: "",
                messages: &msgs,
                max_tokens: None,
                purpose: RequestPurpose::Chat,
                streaming: true,
                reasoning_effort: None,
                chatgpt_supported_efforts: None,
            };
            let out = execute(
                &req,
                Some(&secret),
                &AtomicBool::new(false),
                Duration::from_secs(5),
                &mut |_| Ok(()),
            )
            .unwrap();
            assert_eq!(out.text, "OK-DONE");
            server.join().unwrap();
        }

        // 场景 3: 网关忽略 stream=true 返回普通 JSON 自动回退
        {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let server = thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                read_http_request(&mut socket);
                let body = r#"{"model":"fallback-m","choices":[{"finish_reason":"stop","message":{"content":"JSON 译文","reasoning_content":"隐藏推理"}}],"usage":{"prompt_tokens":2,"completion_tokens":4}}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                socket.write_all(resp.as_bytes()).unwrap();
            });
            let provider = make_provider(
                AiProtocol::OpenaiCompatible,
                &format!("http://{addr}/v1"),
                AuthMode::ApiKey,
            );
            let req = ProtocolRequest {
                provider: &provider,
                model: "mimo-v2.6-flash",
                system_prompt: "Translate",
                messages: &msgs,
                max_tokens: Some(1024),
                purpose: RequestPurpose::Translation,
                streaming: true,
                reasoning_effort: None,
                chatgpt_supported_efforts: None,
            };
            let out = execute(
                &req,
                Some(&secret),
                &AtomicBool::new(false),
                Duration::from_secs(5),
                &mut |_| Ok(()),
            )
            .unwrap();
            assert_eq!(out.text, "JSON 译文");
            assert_eq!(out.reasoning, "隐藏推理");
            assert_eq!(out.model, "fallback-m");
            server.join().unwrap();
        }
    }

    #[test]
    #[ignore = "Requires Windows loopback networking outside the agent sandbox"]
    fn mock_server_verifies_custom_anthropic_responses_and_ollama_ndjson() {
        let msgs = [ProtocolMessage {
            role: MessageRole::User,
            content: "Explain".into(),
        }];
        let secret = Secret::from_key("dummy-key".into()).unwrap();

        // 1. Anthropic 自定义中转地址（带 /proxy/v1 + thinking_delta + text_delta）
        {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let server = thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                let (headers, body) = read_http_request(&mut socket);
                let lower = headers.to_ascii_lowercase();
                assert!(lower.starts_with("post /proxy/v1/messages "));
                assert!(lower.contains("x-api-key: dummy-key"));
                assert_eq!(body["system"], "Claude Sys");
                let sse = concat!(
                    "data: {\"type\":\"message_start\",\"message\":{\"model\":\"claude-actual\",\"usage\":{\"input_tokens\":6}}}\n\n",
                    "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"先分析\"}}\n\n",
                    "data: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"结论\"}}\n\n",
                    "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":4}}\n\n",
                    "data: {\"type\":\"message_stop\"}\n\n"
                );
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    sse.len(),
                    sse
                );
                socket.write_all(resp.as_bytes()).unwrap();
            });
            let provider = make_provider(
                AiProtocol::Anthropic,
                &format!("http://{addr}/proxy/v1"),
                AuthMode::Anthropic,
            );
            let req = ProtocolRequest {
                provider: &provider,
                model: "claude-sonnet-4-6",
                system_prompt: "Claude Sys",
                messages: &msgs,
                max_tokens: Some(4096),
                purpose: RequestPurpose::Chat,
                streaming: true,
                reasoning_effort: None,
                chatgpt_supported_efforts: None,
            };
            let out = execute(
                &req,
                Some(&secret),
                &AtomicBool::new(false),
                Duration::from_secs(5),
                &mut |_| Ok(()),
            )
            .unwrap();
            assert_eq!(out.text, "结论");
            assert_eq!(out.reasoning, "先分析");
            assert_eq!(out.model, "claude-actual");
            assert_eq!(out.usage["output_tokens"], 4);
            server.join().unwrap();
        }

        // 2. OpenAI Responses 流式协议
        {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let server = thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                let (headers, body) = read_http_request(&mut socket);
                assert!(headers.to_ascii_lowercase().starts_with("post /v1/responses "));
                assert_eq!(body["store"], false);
                let sse = concat!(
                    "event: response.output_text.delta\ndata: {\"sequence_number\":1,\"delta\":\"Responses 回复\"}\n\n",
                    "event: response.completed\ndata: {\"response\":{\"model\":\"gpt-5-mini\",\"usage\":{\"output_tokens\":8}}}\n\n"
                );
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    sse.len(),
                    sse
                );
                socket.write_all(resp.as_bytes()).unwrap();
            });
            let provider = make_provider(
                AiProtocol::OpenaiResponses,
                &format!("http://{addr}/v1"),
                AuthMode::Bearer,
            );
            let req = ProtocolRequest {
                provider: &provider,
                model: "gpt-5-mini",
                system_prompt: "Resp Sys",
                messages: &msgs,
                max_tokens: Some(4096),
                purpose: RequestPurpose::Chat,
                streaming: true,
                reasoning_effort: None,
                chatgpt_supported_efforts: None,
            };
            let out = execute(
                &req,
                Some(&secret),
                &AtomicBool::new(false),
                Duration::from_secs(5),
                &mut |_| Ok(()),
            )
            .unwrap();
            assert_eq!(out.text, "Responses 回复");
            assert_eq!(out.model, "gpt-5-mini");
            assert_eq!(out.usage["output_tokens"], 8);
            server.join().unwrap();
        }

        // 3. Ollama 本地（先 GET /api/tags 再 POST /api/chat NDJSON）
        {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let server = thread::spawn(move || {
                // 第一次连接: /api/tags
                let (mut s1, _) = listener.accept().unwrap();
                let (h1, _) = read_http_request(&mut s1);
                assert!(h1.to_ascii_lowercase().starts_with("get /api/tags "));
                let tags = r#"{"models":[{"name":"qwen3:8b"}]}"#;
                let r1 = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    tags.len(),
                    tags
                );
                s1.write_all(r1.as_bytes()).unwrap();
                drop(s1);

                // 第二次连接: /api/chat
                let (mut s2, _) = listener.accept().unwrap();
                let (h2, b2) = read_http_request(&mut s2);
                assert!(h2.to_ascii_lowercase().starts_with("post /api/chat "));
                assert_eq!(b2["model"], "qwen3:8b");
                let ndjson = concat!(
                    "{\"message\":{\"thinking\":\"本地推理\",\"content\":\"本地\"},\"done\":false}\n",
                    "{\"message\":{\"content\":\"回答\"},\"done\":false}\n",
                    "{\"model\":\"qwen3:8b\",\"done\":true,\"prompt_eval_count\":10,\"eval_count\":5}\n"
                );
                let r2 = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    ndjson.len(),
                    ndjson
                );
                s2.write_all(r2.as_bytes()).unwrap();
            });
            let provider = make_provider(
                AiProtocol::Ollama,
                &format!("http://{addr}"),
                AuthMode::None,
            );
            let req = ProtocolRequest {
                provider: &provider,
                model: "qwen3:8b",
                system_prompt: "Local Sys",
                messages: &msgs,
                max_tokens: Some(4096),
                purpose: RequestPurpose::Chat,
                streaming: true,
                reasoning_effort: None,
                chatgpt_supported_efforts: None,
            };
            let out = execute(
                &req,
                None,
                &AtomicBool::new(false),
                Duration::from_secs(5),
                &mut |_| Ok(()),
            )
            .unwrap();
            assert_eq!(out.text, "本地回答");
            assert_eq!(out.reasoning, "本地推理");
            assert_eq!(out.model, "qwen3:8b");
            assert_eq!(out.usage["output_tokens"], 5);
            server.join().unwrap();
        }
    }

    #[test]
    fn conservative_reasoning_effort_maps_whitelisted_models_and_guards_translation_and_relays() {
        let msgs = [ProtocolMessage {
            role: MessageRole::User,
            content: "Prove this theorem.".into(),
        }];

        // 1. OpenAI Compatible (official OpenAI + Gemini)
        let openai = make_provider(
            AiProtocol::OpenaiCompatible,
            "https://api.openai.com/v1",
            AuthMode::Bearer,
        );
        let openai_base = url::Url::parse(&openai.base_url).unwrap();
        let req = ProtocolRequest {
            provider: &openai,
            model: "gpt-5-mini",
            system_prompt: "SYS",
            messages: &msgs,
            max_tokens: None,
            purpose: RequestPurpose::Chat,
            streaming: true,
            reasoning_effort: Some(ReasoningEffort::High),
            chatgpt_supported_efforts: None,
        };
        assert_eq!(
            build_openai_compatible_body(&req, &openai_base, true)["reasoning_effort"],
            "high"
        );
        // 翻译链路绝不注入 reasoning_effort
        let trans_req = ProtocolRequest {
            purpose: RequestPurpose::Translation,
            ..req
        };
        assert!(build_openai_compatible_body(&trans_req, &openai_base, true)
            .get("reasoning_effort")
            .is_none());
        // 非分级或早期不支持的型号（gpt-5-chat-latest, o1-mini, gpt-4o）一律静默忽略
        for unsupported in ["gpt-5-chat-latest", "o1-mini", "o1-preview", "gpt-4o"] {
            let skip_req = ProtocolRequest {
                model: unsupported,
                ..req
            };
            assert!(build_openai_compatible_body(&skip_req, &openai_base, true)
                .get("reasoning_effort")
                .is_none());
        }

        // Gemini OpenAI 兼容官方端点支持分级
        let gemini = make_provider(
            AiProtocol::OpenaiCompatible,
            "https://generativelanguage.googleapis.com/v1beta/openai",
            AuthMode::Bearer,
        );
        let gemini_base = url::Url::parse(&gemini.base_url).unwrap();
        let gemini_req = ProtocolRequest {
            provider: &gemini,
            model: "gemini-2.5-pro",
            system_prompt: "SYS",
            messages: &msgs,
            max_tokens: None,
            purpose: RequestPurpose::Chat,
            streaming: true,
            reasoning_effort: Some(ReasoningEffort::Medium),
            chatgpt_supported_efforts: None,
        };
        assert_eq!(
            build_openai_compatible_body(&gemini_req, &gemini_base, true)["reasoning_effort"],
            "medium"
        );

        // OpenRouter 与第三方中转站不在首批白名单中，绝不注入
        for url_str in [
            "https://openrouter.ai/api/v1",
            "https://api.deepseek.com",
            "https://relay.custom.test/v1",
        ] {
            let other = make_provider(AiProtocol::OpenaiCompatible, url_str, AuthMode::Bearer);
            let other_base = url::Url::parse(&other.base_url).unwrap();
            let other_req = ProtocolRequest {
                provider: &other,
                model: "gpt-5",
                system_prompt: "SYS",
                messages: &msgs,
                max_tokens: None,
                purpose: RequestPurpose::Chat,
                streaming: true,
                reasoning_effort: Some(ReasoningEffort::High),
                chatgpt_supported_efforts: None,
            };
            let body = build_openai_compatible_body(&other_req, &other_base, true);
            assert!(body.get("reasoning_effort").is_none());
            assert!(body.get("reasoning").is_none());
        }

        // 2. OpenAI Responses & ChatGPT OAuth
        let resp_provider = make_provider(
            AiProtocol::OpenaiResponses,
            "https://api.openai.com/v1",
            AuthMode::Bearer,
        );
        let resp_req = ProtocolRequest {
            provider: &resp_provider,
            model: "o3-mini",
            system_prompt: "SYS",
            messages: &msgs,
            max_tokens: chat_max_tokens(
                &resp_provider,
                Some(&openai_base),
                "o3-mini",
                Some(ReasoningEffort::Low),
                None,
            ),
            purpose: RequestPurpose::Chat,
            streaming: true,
            reasoning_effort: Some(ReasoningEffort::Low),
            chatgpt_supported_efforts: None,
        };
        let resp_body = build_openai_responses_body(&resp_req, &openai_base, true);
        assert_eq!(resp_body["reasoning"]["effort"], "low");
        assert!(resp_body["reasoning"].get("summary").is_none());
        assert_eq!(resp_body["max_output_tokens"], 16_384);

        // 3. Anthropic 官方（需 auth == Anthropic）：4.6 自适应 vs 4.5 预算模式
        let claude = make_provider(
            AiProtocol::Anthropic,
            "https://api.anthropic.com",
            AuthMode::Anthropic,
        );
        let claude_base = url::Url::parse(&claude.base_url).unwrap();
        let adaptive_req = ProtocolRequest {
            provider: &claude,
            model: "claude-sonnet-4-6",
            system_prompt: "SYS",
            messages: &msgs,
            max_tokens: Some(4096),
            purpose: RequestPurpose::Chat,
            streaming: true,
            reasoning_effort: Some(ReasoningEffort::High),
            chatgpt_supported_efforts: None,
        };
        let adaptive_body = build_anthropic_body(&adaptive_req, &claude_base, true);
        assert_eq!(adaptive_body["thinking"]["type"], "adaptive");
        assert_eq!(adaptive_body["output_config"]["effort"], "high");
        assert_eq!(adaptive_body["max_tokens"], 16_384);

        let budget_req = ProtocolRequest {
            model: "claude-sonnet-4-5",
            reasoning_effort: Some(ReasoningEffort::Medium),
            ..adaptive_req
        };
        let budget_body = build_anthropic_body(&budget_req, &claude_base, true);
        assert_eq!(budget_body["thinking"]["type"], "enabled");
        assert_eq!(budget_body["thinking"]["budget_tokens"], 6144);
        assert_eq!(budget_body["max_tokens"], 10_240);

        // Anthropic 非标准鉴权（如 Bearer 中转）或非官方端点不启用分级
        let claude_bearer = make_provider(
            AiProtocol::Anthropic,
            "https://api.anthropic.com",
            AuthMode::Bearer,
        );
        let bearer_req = ProtocolRequest {
            provider: &claude_bearer,
            ..adaptive_req
        };
        let bearer_body = build_anthropic_body(&bearer_req, &claude_base, true);
        assert!(bearer_body.get("thinking").is_none());
        assert!(bearer_body.get("output_config").is_none());

        // 4. Ollama 本地：仅 gpt-oss 支持字符分级，qwen3 等忽略
        let ollama = make_provider(AiProtocol::Ollama, "http://127.0.0.1:11434", AuthMode::None);
        let ollama_base = url::Url::parse(&ollama.base_url).unwrap();
        let oss_req = ProtocolRequest {
            provider: &ollama,
            model: "gpt-oss:20b",
            system_prompt: "SYS",
            messages: &msgs,
            max_tokens: chat_max_tokens(
                &ollama,
                Some(&ollama_base),
                "gpt-oss:20b",
                Some(ReasoningEffort::High),
                None,
            ),
            purpose: RequestPurpose::Chat,
            streaming: true,
            reasoning_effort: Some(ReasoningEffort::High),
            chatgpt_supported_efforts: None,
        };
        let oss_body = build_ollama_body(&oss_req, &ollama_base, "gpt-oss:20b");
        assert_eq!(oss_body["think"], "high");
        assert_eq!(oss_body["options"]["num_predict"], 16_384);

        let qwen_body = build_ollama_body(&oss_req, &ollama_base, "qwen3:8b");
        assert!(qwen_body.get("think").is_none());

        // 5. 多点号、多连字符、日期后缀及 ChatGPT 服务端下发档位覆盖测试
        for dotted_openai in [
            "gpt-5.1",
            "gpt-5.2",
            "gpt-5.3-codex",
            "gpt-5.4-mini",
            "gpt-5.4.1",
            "gpt-6.2-sol",
        ] {
            let r = ProtocolRequest {
                model: dotted_openai,
                ..req
            };
            assert_eq!(
                build_openai_compatible_body(&r, &openai_base, true)["reasoning_effort"],
                "high",
                "expected OpenAI dotted model {dotted_openai} to pass"
            );
            assert!(model_uses_max_completion_tokens(dotted_openai));
        }
        for excluded_openai in ["o3-deep-research", "o4-mini-deep-research", "gpt-5.2-chat-latest"] {
            let r = ProtocolRequest {
                model: excluded_openai,
                ..req
            };
            assert!(build_openai_compatible_body(&r, &openai_base, true)
                .get("reasoning_effort")
                .is_none());
        }

        // ChatGPT OAuth 优先尊重服务端 supported_reasoning_levels（支持自定义代号，且拦截不在列表内的档位）
        let chatgpt = make_provider(
            AiProtocol::ChatgptOauth,
            "https://api.openai.com/v1",
            AuthMode::Bearer,
        );
        let server_levels = [ReasoningEffort::Medium, ReasoningEffort::High];
        let cg_allowed = ProtocolRequest {
            provider: &chatgpt,
            model: "codex-custom-slug",
            system_prompt: "SYS",
            messages: &msgs,
            max_tokens: None,
            purpose: RequestPurpose::Chat,
            streaming: true,
            reasoning_effort: Some(ReasoningEffort::High),
            chatgpt_supported_efforts: Some(&server_levels),
        };
        assert_eq!(
            build_openai_responses_body(&cg_allowed, &openai_base, true)["reasoning"]["effort"],
            "high"
        );
        let cg_disallowed = ProtocolRequest {
            reasoning_effort: Some(ReasoningEffort::Low),
            ..cg_allowed
        };
        assert!(build_openai_responses_body(&cg_disallowed, &openai_base, true)
            .get("reasoning")
            .is_none());

        // Claude 多点号、版本倒置与日期后缀
        let claude_46_alt = ProtocolRequest {
            model: "claude-4.6-sonnet-20260301",
            ..adaptive_req
        };
        assert_eq!(
            build_anthropic_body(&claude_46_alt, &claude_base, true)["thinking"]["type"],
            "adaptive"
        );
        let claude_45_dated = ProtocolRequest {
            model: "claude-sonnet-4-5-20250929",
            reasoning_effort: Some(ReasoningEffort::Low),
            ..adaptive_req
        };
        let claude_45_body = build_anthropic_body(&claude_45_dated, &claude_base, true);
        assert_eq!(claude_45_body["thinking"]["type"], "enabled");
        assert_eq!(claude_45_body["thinking"]["budget_tokens"], 2048);

        // Gemini 多分隔符与非文本过滤
        for g_ok in ["gemini-2-5-pro", "gemini-3.1-pro-preview", "gemini-4.0-hydrogen"] {
            let gr = ProtocolRequest {
                model: g_ok,
                ..gemini_req
            };
            assert_eq!(
                build_openai_compatible_body(&gr, &gemini_base, true)["reasoning_effort"],
                "medium"
            );
        }
        let g_audio = ProtocolRequest {
            model: "gemini-2.5-flash-native-audio-dialog",
            ..gemini_req
        };
        assert!(build_openai_compatible_body(&g_audio, &gemini_base, true)
            .get("reasoning_effort")
            .is_none());

        // Ollama 点号变体
        assert_eq!(
            build_ollama_body(&oss_req, &ollama_base, "gpt-oss.20b:latest")["think"],
            "high"
        );
    }
}
