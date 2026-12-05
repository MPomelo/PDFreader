// 统一 AI 协议引擎：集中处理 OpenAI Chat Completions、OpenAI Responses、
// Anthropic Messages（支持自定义 Base URL）与本机 Ollama 的请求构建、流式/非流式解析。
// 对话（chat.rs）、翻译（translation.rs）与连通性测试（ai_provider_test）共用本引擎，
// 消除测试通过但真实对话/翻译因请求体或兼容参数差异失败的问题。

use crate::{
    ai_http,
    ai_registry::{
        normalize_provider_base_url, AiProtocol, AiProvider, SystemRoleMode, TokenParam,
    },
    chat,
    chat_api,
    openai_compat,
    secrets::Secret,
    sse::Completion,
    translation_protocol as dedicated,
};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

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

pub fn anthropic_endpoint(base: &url::Url, suffix: &str) -> Result<url::Url, String> {
    if base.path().trim_end_matches('/').ends_with("/v1") {
        openai_compat::endpoint_url(base, suffix)
    } else {
        openai_compat::endpoint_url(base, &format!("v1/{suffix}"))
    }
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

fn model_uses_max_completion_tokens(model: &str) -> bool {
    let bare = model
        .trim()
        .rsplit('/')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    bare == "gpt-5"
        || bare.starts_with("gpt-5-")
        || bare == "o1"
        || bare.starts_with("o1-")
        || bare == "o3"
        || bare.starts_with("o3-")
        || bare == "o4"
        || bare.starts_with("o4-")
}

fn is_official_endpoint(url: &url::Url, host: &str, paths: &[&str]) -> bool {
    url.scheme() == "https"
        && url.host_str() == Some(host)
        && url.port().is_none()
        && paths.contains(&url.path())
}

fn should_use_max_completion_tokens(
    provider: &AiProvider,
    base: &url::Url,
    model: &str,
) -> bool {
    let explicit = provider
        .models
        .iter()
        .find(|m| m.id == model)
        .and_then(|m| m.token_param)
        .unwrap_or(TokenParam::Auto);
    match explicit {
        TokenParam::MaxCompletionTokens => true,
        TokenParam::MaxTokens => false,
        TokenParam::Auto => {
            let trimmed = model.trim();
            let mimo = matches!(
                trimmed,
                "mimo-v2.6-flash" | "mimo-v2.6-pro" | "mimo-v2.6-pro-ultraspeed"
            ) && (is_official_endpoint(base, "api.xiaomimimo.com", &["/v1"])
                || is_official_endpoint(base, "token-plan-cn.xiaomimimo.com", &["/v1"]));
            let openai = is_official_endpoint(base, "api.openai.com", &["/v1"]);
            mimo || openai || model_uses_max_completion_tokens(trimmed)
        }
    }
}

fn should_disable_thinking_on_translate(
    provider: &AiProvider,
    base: &url::Url,
    model: &str,
) -> bool {
    if let Some(explicit) = provider
        .compatibility
        .as_ref()
        .and_then(|c| c.disable_thinking_on_translate)
    {
        return explicit;
    }
    let trimmed = model.trim();
    let mimo = matches!(
        trimmed,
        "mimo-v2.6-flash" | "mimo-v2.6-pro" | "mimo-v2.6-pro-ultraspeed"
    ) && (is_official_endpoint(base, "api.xiaomimimo.com", &["/v1"])
        || is_official_endpoint(base, "token-plan-cn.xiaomimimo.com", &["/v1"]));
    let deepseek = matches!(
        trimmed,
        "deepseek-flash" | "deepseek-v4-pro" | "deepseek-v4-flash" | "deepseek-v4-flash-vision-exp"
    ) && is_official_endpoint(base, "api.deepseek.com", &["/", "/v1"]);
    mimo || deepseek
}

pub fn build_openai_compatible_body(
    req: &ProtocolRequest<'_>,
    base: &url::Url,
    streaming: bool,
) -> Value {
    let system_mode = req
        .provider
        .compatibility
        .as_ref()
        .and_then(|c| c.system_role_mode)
        .unwrap_or(SystemRoleMode::System);
    let system_prompt = req.system_prompt.trim();

    let mut messages: Vec<Value> = req
        .messages
        .iter()
        .map(|msg| {
            let role = match msg.role {
                MessageRole::User => "user",
                MessageRole::Assistant => "assistant",
            };
            json!({ "role": role, "content": msg.content })
        })
        .collect();

    if !system_prompt.is_empty() {
        match system_mode {
            SystemRoleMode::System => {
                messages.insert(0, json!({ "role": "system", "content": system_prompt }));
            }
            SystemRoleMode::Developer => {
                messages.insert(0, json!({ "role": "developer", "content": system_prompt }));
            }
            SystemRoleMode::MergeIntoUser => {
                if let Some(first_user) = messages.iter_mut().find(|m| m["role"] == "user") {
                    let original = first_user["content"].as_str().unwrap_or("");
                    first_user["content"] = json!(format!("{system_prompt}\n\n{original}"));
                } else {
                    messages.insert(0, json!({ "role": "user", "content": system_prompt }));
                }
            }
        }
    }

    let model = req.model.trim();
    let mut body = json!({
        "model": model,
        "messages": messages,
        "stream": streaming,
    });

    if let Some(limit) = req.max_tokens {
        let field = if should_use_max_completion_tokens(req.provider, base, model) {
            "max_completion_tokens"
        } else {
            "max_tokens"
        };
        body[field] = json!(limit);
    }

    if req.purpose == RequestPurpose::Translation
        && should_disable_thinking_on_translate(req.provider, base, model)
    {
        body["thinking"] = json!({ "type": "disabled" });
    }

    if streaming
        && req.purpose == RequestPurpose::Translation
        && is_official_endpoint(base, "api.openai.com", &["/v1"])
    {
        body["stream_options"] = json!({ "include_usage": true });
    }

    body
}

pub fn build_openai_responses_body(req: &ProtocolRequest<'_>, streaming: bool) -> Value {
    let input: Vec<Value> = req
        .messages
        .iter()
        .map(|msg| {
            let role = match msg.role {
                MessageRole::User => "user",
                MessageRole::Assistant => "assistant",
            };
            json!({ "role": role, "content": msg.content })
        })
        .collect();
    let mut body = json!({
        "model": req.model.trim(),
        "input": input,
        "store": false,
        "stream": streaming,
    });
    if !req.system_prompt.trim().is_empty() {
        body["instructions"] = json!(req.system_prompt);
    }
    if let Some(limit) = req.max_tokens {
        if req.provider.protocol != AiProtocol::ChatgptOauth {
            body["max_output_tokens"] = json!(limit);
        }
    }
    body
}

pub fn build_anthropic_body(req: &ProtocolRequest<'_>, streaming: bool) -> Value {
    let messages: Vec<Value> = req
        .messages
        .iter()
        .map(|msg| {
            let role = match msg.role {
                MessageRole::User => "user",
                MessageRole::Assistant => "assistant",
            };
            json!({ "role": role, "content": msg.content })
        })
        .collect();
    let mut body = json!({
        "model": req.model.trim(),
        "messages": messages,
        "stream": streaming,
        "max_tokens": req.max_tokens.unwrap_or(4096),
    });
    if !req.system_prompt.trim().is_empty() {
        body["system"] = json!(req.system_prompt);
    }
    body
}

pub fn build_ollama_body(req: &ProtocolRequest<'_>, model: &str) -> Value {
    let mut messages: Vec<Value> = req
        .messages
        .iter()
        .map(|msg| {
            let role = match msg.role {
                MessageRole::User => "user",
                MessageRole::Assistant => "assistant",
            };
            json!({ "role": role, "content": msg.content })
        })
        .collect();
    if !req.system_prompt.trim().is_empty() {
        messages.insert(0, json!({ "role": "system", "content": req.system_prompt }));
    }
    json!({
        "model": model,
        "messages": messages,
        "stream": true,
        "options": { "num_predict": req.max_tokens.unwrap_or(4096) }
    })
}

fn parse_openai_compatible_json(
    body: &[u8],
    requested_model: &str,
    purpose: RequestPurpose,
) -> Result<ProtocolOutput, String> {
    let data: Value = serde_json::from_slice(body).map_err(|_| {
        if purpose == RequestPurpose::Translation {
            "服务返回了无效 JSON；未作为译文保存。"
        } else {
            "API 返回了无法识别的回复格式。"
        }
    })?;
    let choice = data["choices"].get(0).ok_or_else(|| {
        if purpose == RequestPurpose::Translation {
            "响应缺少 choices；未得到译文。"
        } else {
            "API 回复缺少正文。"
        }
    })?;
    if let Some(reason) = choice["finish_reason"]
        .as_str()
        .map(str::trim)
        .filter(|r| !r.is_empty())
    {
        let lower = reason.to_ascii_lowercase();
        if !openai_compat::is_normal_finish_reason(&lower) {
            return Err(match lower.as_str() {
                "length" | "max_tokens" => {
                    if purpose == RequestPurpose::Translation {
                        "输出被截断，未作为完整译文保存；请缩短选区或提高输出上限后重试。"
                    } else {
                        "API 回复被截断，请缩短上下文后重试。"
                    }
                }
                "content_filter" | "safety" | "recitation" => {
                    if purpose == RequestPurpose::Translation {
                        "服务过滤了输出，未得到完整译文。"
                    } else {
                        "API 服务过滤了回复。"
                    }
                }
                _ => {
                    if purpose == RequestPurpose::Translation {
                        "响应未正常结束，未作为完整译文保存。"
                    } else {
                        "API 回复未正常结束。"
                    }
                }
            }
            .into());
        }
    } else if purpose == RequestPurpose::Translation {
        return Err("响应未正常结束，未作为完整译文保存。".into());
    }

    let text = openai_compat::extract_text_content(&choice["message"]["content"]).map_err(|_| {
        if purpose == RequestPurpose::Translation {
            "未得到正式译文（正文格式无效），请检查模型设置。"
        } else {
            "API 返回了无法识别的正文格式。"
        }
    })?;
    if text.trim().is_empty() {
        return Err(if purpose == RequestPurpose::Translation {
            "未得到正式译文（可能只有思考内容），请检查模型设置。"
        } else {
            "API 回复缺少正文。"
        }
        .into());
    }
    let reasoning_raw = if !choice["message"]["reasoning_content"].is_null() {
        &choice["message"]["reasoning_content"]
    } else {
        &choice["message"]["reasoning"]
    };
    let reasoning = openai_compat::extract_text_content(reasoning_raw).unwrap_or_default();
    let model = data["model"]
        .as_str()
        .filter(|m| !m.trim().is_empty() && m.len() <= 256)
        .unwrap_or(requested_model)
        .to_owned();
    let usage = if data["usage"].is_object() {
        chat_api::usage(&data["usage"])
    } else {
        Value::Null
    };
    Ok(ProtocolOutput {
        text,
        reasoning,
        model,
        usage,
    })
}

#[derive(Default)]
struct ResponsesSseParser {
    seen: HashSet<u64>,
    text: String,
    reasoning: String,
    model: String,
    usage: Value,
    done: bool,
}

impl ResponsesSseParser {
    fn push_event(&mut self, event: &str, data: &str) -> Result<(String, String), String> {
        if event == "error" {
            return Err("服务报告对话失败，可手动重试。".into());
        }
        if data.is_empty() || data.trim() == "[DONE]" {
            return Ok((String::new(), String::new()));
        }
        let value: Value =
            serde_json::from_str(data).map_err(|_| "对话服务返回了无效的流式数据。")?;
        if let Some(seq) = value["sequence_number"].as_u64() {
            if !self.seen.insert(seq) {
                return Ok((String::new(), String::new()));
            }
        }
        let kind = value["type"].as_str().unwrap_or(event);
        let mut delta_text = String::new();
        let mut delta_reasoning = String::new();
        match kind {
            "error" | "response.failed" | "response.incomplete" => {
                return Err("服务未完成此回复，可调整输入后重试。".into());
            }
            "response.output_text.delta" | "response.refusal.delta" => {
                if let Some(piece) = value["delta"].as_str() {
                    self.text.push_str(piece);
                    delta_text.push_str(piece);
                }
            }
            "response.reasoning_summary_text.delta" | "response.reasoning.delta" => {
                if let Some(piece) = value["delta"].as_str() {
                    self.reasoning.push_str(piece);
                    delta_reasoning.push_str(piece);
                }
            }
            "response.completed" => {
                self.model = value["response"]["model"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned();
                self.usage = value["response"]["usage"].clone();
                self.done = true;
            }
            _ => {}
        }
        if self.text.len() + self.reasoning.len() > 2 * 1024 * 1024 {
            return Err("流式回复超过大小限制。".into());
        }
        Ok((delta_text, delta_reasoning))
    }

    fn finish(self, requested_model: &str) -> Result<ProtocolOutput, String> {
        if !self.done || self.text.trim().is_empty() {
            return Err("连接结束时未收到完整回复，可手动重试。".into());
        }
        Ok(ProtocolOutput {
            text: self.text,
            reasoning: self.reasoning,
            model: if self.model.is_empty() {
                requested_model.to_owned()
            } else {
                self.model
            },
            usage: self.usage,
        })
    }
}

fn parse_responses_json(body: &[u8], requested_model: &str) -> Result<ProtocolOutput, String> {
    let value: Value =
        serde_json::from_slice(body).map_err(|_| "Responses 接口返回了无效 JSON。")?;
    if value["status"].as_str().is_some_and(|s| s != "completed") {
        return Err("Responses 接口未完成此回复，可调整输入后重试。".into());
    }
    let mut text = value["output_text"].as_str().unwrap_or("").to_owned();
    let mut reasoning = String::new();
    if text.is_empty() {
        if let Some(items) = value["output"].as_array() {
            for item in items {
                if item["type"] == "message" {
                    if let Some(parts) = item["content"].as_array() {
                        for part in parts {
                            if matches!(
                                part["type"].as_str(),
                                Some("output_text" | "text" | "refusal")
                            ) {
                                if let Some(t) = part["text"]
                                    .as_str()
                                    .or_else(|| part["refusal"].as_str())
                                {
                                    text.push_str(t);
                                }
                            }
                        }
                    }
                } else if item["type"] == "reasoning" {
                    if let Some(summary) = item["summary"].as_array() {
                        for part in summary {
                            if let Some(t) = part["text"].as_str() {
                                reasoning.push_str(t);
                            }
                        }
                    }
                }
            }
        }
    }
    if text.trim().is_empty() {
        return Err("Responses 接口未返回正式正文。".into());
    }
    let model = value["model"]
        .as_str()
        .filter(|m| !m.trim().is_empty() && m.len() <= 256)
        .unwrap_or(requested_model)
        .to_owned();
    Ok(ProtocolOutput {
        text,
        reasoning,
        model,
        usage: value["usage"].clone(),
    })
}

#[derive(Default)]
struct AnthropicSseParser {
    text: String,
    reasoning: String,
    model: String,
    usage: Value,
    stop_reason: String,
    done: bool,
}

impl AnthropicSseParser {
    fn push_event(&mut self, event: &str, data: &str) -> Result<(String, String), String> {
        if event == "error" {
            return Err("服务报告对话失败，可手动重试。".into());
        }
        if data.is_empty() || data.trim() == "[DONE]" {
            return Ok((String::new(), String::new()));
        }
        let value: Value =
            serde_json::from_str(data).map_err(|_| "Anthropic 返回了无效的流式数据。")?;
        let kind = value["type"].as_str().unwrap_or(event);
        let mut delta_text = String::new();
        let mut delta_reasoning = String::new();
        match kind {
            "error" => return Err("Anthropic 未完成此回复，可调整输入后重试。".into()),
            "message_start" => {
                self.model = value["message"]["model"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned();
                self.usage = value["message"]["usage"].clone();
            }
            "content_block_start" => {
                if value["content_block"]["type"] == "text" {
                    if let Some(t) = value["content_block"]["text"].as_str() {
                        self.text.push_str(t);
                        delta_text.push_str(t);
                    }
                } else if value["content_block"]["type"] == "thinking" {
                    if let Some(t) = value["content_block"]["thinking"].as_str() {
                        self.reasoning.push_str(t);
                        delta_reasoning.push_str(t);
                    }
                }
            }
            "content_block_delta" => {
                if value["delta"]["type"] == "text_delta" {
                    if let Some(t) = value["delta"]["text"].as_str() {
                        self.text.push_str(t);
                        delta_text.push_str(t);
                    }
                } else if value["delta"]["type"] == "thinking_delta" {
                    if let Some(t) = value["delta"]["thinking"].as_str() {
                        self.reasoning.push_str(t);
                        delta_reasoning.push_str(t);
                    }
                }
            }
            "message_delta" => {
                if let Some(reason) = value["delta"]["stop_reason"].as_str() {
                    self.stop_reason = reason.to_owned();
                }
                if let (Some(current), Some(usage)) =
                    (self.usage.as_object_mut(), value["usage"].as_object())
                {
                    current.extend(usage.clone());
                }
            }
            "message_stop" => {
                if !matches!(
                    self.stop_reason.as_str(),
                    "end_turn" | "stop_sequence" | "refusal"
                ) {
                    return Err("Claude 的回复在完成前结束，请缩短输入后重试。".into());
                }
                self.done = true;
            }
            _ => {}
        }
        if self.text.len() + self.reasoning.len() > 2 * 1024 * 1024 {
            return Err("流式回复超过大小限制。".into());
        }
        Ok((delta_text, delta_reasoning))
    }

    fn finish(self, requested_model: &str, purpose: RequestPurpose) -> Result<ProtocolOutput, String> {
        if purpose == RequestPurpose::Translation && self.stop_reason == "refusal" {
            return Err("Anthropic 拒绝生成译文。".into());
        }
        if !self.done || self.text.trim().is_empty() {
            return Err("连接结束时未收到完整回复，可手动重试。".into());
        }
        Ok(ProtocolOutput {
            text: self.text,
            reasoning: self.reasoning,
            model: if self.model.is_empty() {
                requested_model.to_owned()
            } else {
                self.model
            },
            usage: self.usage,
        })
    }
}

fn parse_anthropic_json(
    body: &[u8],
    requested_model: &str,
    purpose: RequestPurpose,
) -> Result<ProtocolOutput, String> {
    let value: Value = serde_json::from_slice(body).map_err(|_| "Anthropic 返回了无效的消息。")?;
    match value["stop_reason"].as_str() {
        Some("end_turn" | "stop_sequence") => {}
        Some("max_tokens") => {
            return Err(if purpose == RequestPurpose::Translation {
                "Anthropic 译文被截断，请缩短选区或提高输出上限。"
            } else {
                "Claude 回复被截断，请缩短上下文后重试。"
            }
            .into());
        }
        Some("refusal") => {
            return Err(if purpose == RequestPurpose::Translation {
                "Anthropic 拒绝生成译文。"
            } else {
                "Claude 拒绝回答此请求。"
            }
            .into());
        }
        _ => return Err("Anthropic 消息未正常结束。".into()),
    }
    let mut text = String::new();
    let mut reasoning = String::new();
    if let Some(blocks) = value["content"].as_array() {
        for block in blocks {
            if block["type"] == "text" {
                if let Some(t) = block["text"].as_str() {
                    text.push_str(t);
                }
            } else if block["type"] == "thinking" {
                if let Some(t) = block["thinking"].as_str() {
                    reasoning.push_str(t);
                }
            }
        }
    }
    if text.trim().is_empty() {
        return Err("Anthropic 没有返回正式正文。".into());
    }
    let model = value["model"]
        .as_str()
        .filter(|m| !m.trim().is_empty() && m.len() <= 256)
        .unwrap_or(requested_model)
        .to_owned();
    Ok(ProtocolOutput {
        text,
        reasoning,
        model,
        usage: value["usage"].clone(),
    })
}

#[derive(Default)]
struct OllamaNdjsonParser {
    line: Vec<u8>,
    skip_lf: bool,
    text: String,
    reasoning: String,
    model: String,
    usage: Value,
    done: bool,
}

impl OllamaNdjsonParser {
    fn push(&mut self, bytes: &[u8]) -> Result<(String, String), String> {
        let mut delta_text = String::new();
        let mut delta_reasoning = String::new();
        for &byte in bytes {
            if self.done {
                break;
            }
            if self.skip_lf {
                self.skip_lf = false;
                if byte == b'\n' {
                    continue;
                }
            }
            if matches!(byte, b'\r' | b'\n') {
                self.skip_lf = byte == b'\r';
                let line = String::from_utf8(std::mem::take(&mut self.line))
                    .map_err(|_| "Ollama 返回了无效 UTF-8。")?;
                let trimmed = line.trim_start_matches('\u{feff}').trim();
                if !trimmed.is_empty() {
                    self.parse_line(trimmed, &mut delta_text, &mut delta_reasoning)?;
                }
            } else {
                if self.line.len() >= 256 * 1024 {
                    return Err("单条 Ollama 流式事件过大。".into());
                }
                self.line.push(byte);
            }
        }
        Ok((delta_text, delta_reasoning))
    }

    fn parse_line(
        &mut self,
        line: &str,
        delta_text: &mut String,
        delta_reasoning: &mut String,
    ) -> Result<(), String> {
        let value: Value =
            serde_json::from_str(line).map_err(|_| "Ollama 返回了无效的流式数据。")?;
        if !value["error"].is_null() {
            return Err("Ollama 未完成回复。请检查模型和本机内存后重试。".into());
        }
        if let Some(t) = value["message"]["content"].as_str() {
            self.text.push_str(t);
            delta_text.push_str(t);
        }
        if let Some(r) = value["message"]["thinking"].as_str() {
            self.reasoning.push_str(r);
            delta_reasoning.push_str(r);
        }
        if self.text.len() + self.reasoning.len() > 2 * 1024 * 1024 {
            return Err("Ollama 流式回复超过大小限制。".into());
        }
        if value["done"].as_bool() == Some(true) {
            self.model = value["model"].as_str().unwrap_or_default().to_owned();
            self.usage = json!({
                "input_tokens": value["prompt_eval_count"],
                "output_tokens": value["eval_count"]
            });
            self.done = true;
        }
        Ok(())
    }

    fn finish(mut self, requested_model: &str) -> Result<ProtocolOutput, String> {
        if !self.done && !self.line.is_empty() {
            let line = String::from_utf8(std::mem::take(&mut self.line))
                .map_err(|_| "Ollama 返回了无效 UTF-8。")?;
            let trimmed = line.trim_start_matches('\u{feff}').trim();
            if !trimmed.is_empty() {
                let mut t = String::new();
                let mut r = String::new();
                self.parse_line(trimmed, &mut t, &mut r)?;
            }
        }
        if !self.done || self.text.trim().is_empty() {
            return Err("Ollama 连接结束时未收到完整回复，可手动重试。".into());
        }
        Ok(ProtocolOutput {
            text: self.text,
            reasoning: self.reasoning,
            model: if self.model.is_empty() {
                requested_model.to_owned()
            } else {
                self.model
            },
            usage: self.usage,
        })
    }
}

/// 通过统一协议引擎执行一次 LLM 请求（支持 OpenAI 兼容 / OpenAI Responses / Anthropic / Ollama）。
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
                &mut |event, data| {
                    let delta = parser.push_event(event, None, data)?;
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
            let eof_delta = parser.finish_eof()?;
            if !eof_delta.content.is_empty() || !eof_delta.reasoning.is_empty() {
                on_delta(StreamDelta {
                    text: &eof_delta.content,
                    reasoning: &eof_delta.reasoning,
                })?;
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
                    .map_or(Value::Null, chat_api::usage),
            })
        }
        AiProtocol::OpenaiResponses => {
            let url = openai_compat::endpoint_url(&base, "responses")?;
            let body = build_openai_responses_body(req, streaming);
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

            let mut parser = ResponsesSseParser::default();
            let response = ai_http::request_sse(
                &url,
                auth,
                secret,
                Some(payload),
                cancel,
                timeout,
                &mut |event, data| {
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
            openai_compat::check_http_response_for_auth(Some(&url), Some(auth), &response)?;
            if response.is_json() && !response.body.is_empty() {
                return parse_responses_json(&response.body, model);
            }
            parser.finish(model)
        }
        AiProtocol::Anthropic => {
            let url = anthropic_endpoint(&base, "messages")?;
            let body = build_anthropic_body(req, streaming);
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
                &mut |event, data| {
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
            let body = build_ollama_body(req, &exact_model);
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
        AiProtocol::ChatgptOauth => {
            Err("ChatGPT 订阅请求由独立 OAuth 通道执行。".into())
        }
        _ => Err("专用翻译协议不支持此通用 LLM 调用入口。".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai_registry::{AiModelEntry, AiProviderCompatibility, AuthMode};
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
}
