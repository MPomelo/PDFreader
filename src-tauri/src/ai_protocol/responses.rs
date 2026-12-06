use crate::{ai_registry::AiProtocol, chatgpt};
use serde_json::{json, Value};
use std::collections::HashSet;

use super::{
    reasoning::{classify_reasoning_effort, EffortMode},
    MessageRole, ProtocolOutput, ProtocolRequest, RequestPurpose,
};

pub fn build_openai_responses_body(
    req: &ProtocolRequest<'_>,
    base: &url::Url,
    streaming: bool,
) -> Value {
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
    if req.purpose == RequestPurpose::Chat {
        if let Some(effort) = req.reasoning_effort {
            if classify_reasoning_effort(
                req.provider,
                base,
                req.model,
                Some(effort),
                req.chatgpt_supported_efforts,
            ) == Some(EffortMode::OpenaiResponsesEffort)
            {
                body["reasoning"] = json!({ "effort": effort.as_str() });
            }
        }
    }
    body
}


#[derive(Default)]
pub(crate) struct ResponsesSseParser {
    is_chatgpt: bool,
    seen: HashSet<u64>,
    text: String,
    reasoning: String,
    model: String,
    usage: Value,
    pub(super) done: bool,
}

impl ResponsesSseParser {
    pub(crate) fn new(is_chatgpt: bool) -> Self {
        Self {
            is_chatgpt,
            ..Self::default()
        }
    }

    pub(crate) fn push_event(&mut self, event: &str, data: &str) -> Result<(String, String), String> {
        if event == "error" && !self.is_chatgpt {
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
            "error" | "response.failed" if self.is_chatgpt => {
                let code = value["response"]["error"]["code"]
                    .as_str()
                    .or_else(|| value["error"]["code"].as_str())
                    .or_else(|| value["code"].as_str());
                return Err(chatgpt::response_error(0, code));
            }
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

    pub(super) fn finish(self, requested_model: &str) -> Result<ProtocolOutput, String> {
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

pub(super) fn parse_responses_json(body: &[u8], requested_model: &str) -> Result<ProtocolOutput, String> {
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

