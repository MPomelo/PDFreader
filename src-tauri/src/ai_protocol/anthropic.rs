use crate::openai_compat;
use serde_json::{json, Value};

use super::{
    reasoning::{anthropic_budget_tokens, classify_reasoning_effort, EffortMode},
    MessageRole, ProtocolOutput, ProtocolRequest, RequestPurpose,
};

pub fn anthropic_endpoint(base: &url::Url, suffix: &str) -> Result<url::Url, String> {
    if base.path().trim_end_matches('/').ends_with("/v1") {
        openai_compat::endpoint_url(base, suffix)
    } else {
        openai_compat::endpoint_url(base, &format!("v1/{suffix}"))
    }
}


pub fn build_anthropic_body(
    req: &ProtocolRequest<'_>,
    base: &url::Url,
    streaming: bool,
) -> Value {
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
    let effort_mode = if req.purpose == RequestPurpose::Chat {
        req.reasoning_effort.and_then(|effort| {
            classify_reasoning_effort(
                req.provider,
                base,
                req.model,
                Some(effort),
                req.chatgpt_supported_efforts,
            )
            .map(|m| (effort, m))
        })
    } else {
        None
    };
    let effective_max_tokens = match effort_mode {
        Some((effort, EffortMode::AnthropicBudget)) => {
            req.max_tokens.unwrap_or(4096).max(anthropic_budget_tokens(effort) + 4096)
        }
        Some((_, EffortMode::AnthropicAdaptive)) => req.max_tokens.unwrap_or(4096).max(16_384),
        _ => req.max_tokens.unwrap_or(4096),
    };
    let mut body = json!({
        "model": req.model.trim(),
        "messages": messages,
        "stream": streaming,
        "max_tokens": effective_max_tokens,
    });
    if !req.system_prompt.trim().is_empty() {
        body["system"] = json!(req.system_prompt);
    }
    match effort_mode {
        Some((effort, EffortMode::AnthropicAdaptive)) => {
            body["thinking"] = json!({ "type": "adaptive" });
            body["output_config"] = json!({ "effort": effort.as_str() });
        }
        Some((effort, EffortMode::AnthropicBudget)) => {
            body["thinking"] = json!({
                "type": "enabled",
                "budget_tokens": anthropic_budget_tokens(effort),
            });
        }
        _ => {}
    }
    body
}


#[derive(Default)]
pub(crate) struct AnthropicSseParser {
    pub(crate) text: String,
    reasoning: String,
    model: String,
    usage: Value,
    stop_reason: String,
    pub(crate) done: bool,
}

impl AnthropicSseParser {
    pub(crate) fn push_event(&mut self, event: &str, data: &str) -> Result<(String, String), String> {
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

    pub(crate) fn finish(self, requested_model: &str, purpose: RequestPurpose) -> Result<ProtocolOutput, String> {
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

pub(super) fn parse_anthropic_json(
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

