use serde_json::{json, Value};

use super::{
    reasoning::{classify_reasoning_effort, EffortMode},
    MessageRole, ProtocolOutput, ProtocolRequest, RequestPurpose,
};

pub fn build_ollama_body(req: &ProtocolRequest<'_>, base: &url::Url, model: &str) -> Value {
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
    let mut body = json!({
        "model": model,
        "messages": messages,
        "stream": true,
        "options": { "num_predict": req.max_tokens.unwrap_or(4096) }
    });
    if req.purpose == RequestPurpose::Chat {
        if let Some(effort) = req.reasoning_effort {
            if classify_reasoning_effort(
                req.provider,
                base,
                model,
                Some(effort),
                req.chatgpt_supported_efforts,
            ) == Some(EffortMode::OllamaEffort)
            {
                body["think"] = json!(effort.as_str());
            }
        }
    }
    body
}


#[derive(Default)]
pub(super) struct OllamaNdjsonParser {
    line: Vec<u8>,
    skip_lf: bool,
    text: String,
    reasoning: String,
    model: String,
    usage: Value,
    pub(super) done: bool,
}

impl OllamaNdjsonParser {
    pub(super) fn push(&mut self, bytes: &[u8]) -> Result<(String, String), String> {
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

    pub(super) fn finish(mut self, requested_model: &str) -> Result<ProtocolOutput, String> {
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
