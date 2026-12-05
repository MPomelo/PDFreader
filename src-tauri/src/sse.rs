// Chat Completions SSE only. Split bytes at ASCII line boundaries before UTF-8
// decoding, so neither multibyte characters nor CRLF are damaged by chunking.
use crate::openai_compat;
use serde_json::{json, Value};
use std::collections::HashSet;
#[derive(Default)]
pub struct Completion {
    bytes: Vec<u8>, data: Vec<String>, event: String, event_id: Option<String>, ids: HashSet<String>,
    first_line: bool, skip_lf: bool, finished: Option<String>, done: bool,
    pub text: String, pub reasoning: String, pub model: String, pub usage: Option<Value>,
}
#[derive(Default)]
pub struct Delta { pub content: String, pub reasoning: String }
impl Completion {
    pub fn is_done(&self) -> bool { self.done }
    /// 连接正常关闭时刷新未以空行结尾的尾行/事件，兼容漏发末尾空行的网关。
    pub fn finish_eof(&mut self) -> Result<Delta, String> {
        let mut delta = Delta::default();
        if !self.done && !self.bytes.is_empty() {
            let line = String::from_utf8(std::mem::take(&mut self.bytes))
                .map_err(|_| "流式响应含无效 UTF-8，未得到完整正文。")?;
            self.line(&line, &mut delta)?;
        }
        if !self.done && (!self.data.is_empty() || !self.event.is_empty()) {
            self.dispatch(&mut delta)?;
        }
        Ok(delta)
    }
    fn properly_ended(&self) -> bool {
        self.finished.as_deref() == Some("stop") || (self.done && !self.text.trim().is_empty())
    }
    pub fn push(&mut self, input: &[u8]) -> Result<Delta, String> {
        let mut delta = Delta::default();
        for &byte in input {
            if self.done { break; }
            if self.skip_lf { self.skip_lf = false; if byte == b'\n' { continue; } }
            if byte == b'\r' || byte == b'\n' {
                self.skip_lf = byte == b'\r';
                let line = String::from_utf8(std::mem::take(&mut self.bytes)).map_err(|_| "流式响应含无效 UTF-8，未得到完整正文。")?;
                self.line(&line, &mut delta)?;
            } else {
                if self.bytes.len() >= 256 * 1024 { return Err("单条流式事件过大。".into()); }
                self.bytes.push(byte);
            }
        }
        Ok(delta)
    }
    fn line(&mut self, input: &str, delta: &mut Delta) -> Result<(), String> {
        let line = if !self.first_line { self.first_line = true; input.trim_start_matches('\u{feff}') } else { input };
        if line.is_empty() { return self.dispatch(delta); }
        if line.starts_with(':') { return Ok(()); }
        let (field, value) = line.split_once(':').unwrap_or((line, ""));
        let value = value.strip_prefix(' ').unwrap_or(value);
        match field {
            "data" => { if self.data.iter().map(String::len).sum::<usize>() + value.len() > 512 * 1024 { return Err("流式事件超过大小限制。".into()); } self.data.push(value.into()); },
            "event" => self.event = value.into(),
            "id" if !value.contains('\0') => self.event_id = Some(value.into()),
            _ => {}, // retry/id do not cause automatic reconnection or a paid retry.
        }
        Ok(())
    }
    /// 消费由 `eventsource-stream` 等标准 SSE 解析器拆出的单条事件。
    pub fn push_event(&mut self, event: &str, id: Option<&str>, data: &str) -> Result<Delta, String> {
        let mut delta = Delta::default();
        if self.done {
            return Ok(delta);
        }
        if data.len() > 512 * 1024 {
            return Err("流式事件超过大小限制。".into());
        }
        self.dispatch_event(event, id, data, &mut delta)?;
        Ok(delta)
    }
    fn dispatch(&mut self, delta: &mut Delta) -> Result<(), String> {
        let event = std::mem::take(&mut self.event);
        let id = self.event_id.take();
        let data = std::mem::take(&mut self.data).join("\n");
        self.dispatch_event(&event, id.as_deref(), &data, delta)
    }
    fn dispatch_event(&mut self, event: &str, id: Option<&str>, data: &str, delta: &mut Delta) -> Result<(), String> {
        if event == "error" { return Err("服务发送了流式错误；当前内容未完成，请手动重试。".into()); }
        if data.is_empty() || matches!(event, "ping" | "heartbeat") { return Ok(()); }
        if let Some(id) = id.filter(|s| !s.is_empty()) {
            if !self.ids.insert(id.to_owned()) { return Ok(()); }
            if self.ids.len() > 32768 { return Err("流式事件标识过多。".into()); }
        }
        if data.trim() == "[DONE]" { self.done = true; return Ok(()); }
        let value: Value = serde_json::from_str(data).map_err(|_| "流式事件不是有效 JSON；当前内容未完成。")?;
        if value.get("error").is_some() { return Err("服务发送了流式错误；当前内容未完成，请手动重试。".into()); }
        if let Some(model) = value["model"].as_str().filter(|s| s.len() <= 256) { self.model = model.into(); }
        if value["usage"].is_object() { self.usage = Some(value["usage"].clone()); }
        // 许多兼容接口在最后一个仅含 usage 或元数据的事件中会省略 choices 或将其置为 null。
        let Some(choices) = value["choices"].as_array() else { return Ok(()); };
        for choice in choices {
            if choice["index"].as_u64().unwrap_or(0) != 0 { continue; }
            let content = openai_compat::extract_text_content(&choice["delta"]["content"])
                .map_err(|_| "流式正文类型无效，当前回复未完成。")?;
            let reasoning_raw = if !choice["delta"]["reasoning_content"].is_null() {
                &choice["delta"]["reasoning_content"]
            } else {
                &choice["delta"]["reasoning"]
            };
            let reasoning = openai_compat::extract_text_content(reasoning_raw)
                .map_err(|_| "流式正文类型无效，当前回复未完成。")?;
            if self.finished.is_some() && (!content.is_empty() || !reasoning.is_empty()) { return Err("服务在结束事件后继续返回正文，当前回复未完成。".into()); }
            self.text.push_str(&content); delta.content.push_str(&content);
            self.reasoning.push_str(&reasoning); delta.reasoning.push_str(&reasoning);
            if self.text.len() + self.reasoning.len() > 2 * 1024 * 1024 { return Err("流式回复超过大小限制。".into()); }
            if let Some(reason) = choice["finish_reason"].as_str().map(str::trim).filter(|r| !r.is_empty()) {
                let lower = reason.to_ascii_lowercase();
                if openai_compat::is_normal_finish_reason(&lower) {
                    self.finished = Some("stop".into());
                } else {
                    return Err(match lower.as_str() {
                        "length" | "max_tokens" => "输出被截断，请缩短上下文后重试。",
                        "content_filter" | "safety" | "recitation" => "输出被服务过滤。",
                        _ => "流式响应异常结束。",
                    }.into());
                }
            }
        }
        Ok(())
    }
    pub fn complete(&self) -> Result<Value, String> {
        if !self.properly_ended() { return Err("流式连接中断或未正常结束；当前内容未完成，可切换非流式后手动重试。".into()); }
        if self.text.trim().is_empty() { return Err("未得到正式译文，只有思考内容或空响应。".into()); }
        Ok(json!({"model":self.model,"choices":[{"finish_reason":"stop","message":{"content":self.text,"reasoning_content":self.reasoning}}],"usage":self.usage}))
    }
    pub fn confirm_chat(&self) -> Result<(), String> {
        // 兼容发完终态 stop 即断连，或发完正文后仅发送 [DONE] 的第三方网关。
        if !self.properly_ended() || !self.bytes.is_empty() || !self.data.is_empty() || !self.event.is_empty() {
            return Err("API 流式回复未正常结束。可在 AI设置中关闭流式输出后手动重试。".into());
        }
        if self.text.trim().is_empty() { return Err("API 没有返回正文。".into()); }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn stream() -> Vec<u8> { concat!("\u{feff}: heartbeat\r\n\r\n", "id: 1\r\ndata: {\"choices\":[{\"delta\":{\"reasoning_content\":\"分析 α\"}}]}\r\n\r\n", "data: {\"model\":\"actual\",\n", "data: \"choices\":[{\"index\":0,\"delta\":{\"content\":\"中文 $x_1$\"}}]}\n\n", "data: {\"choices\":[{\"delta\":{\"content\":\"$\"},\"finish_reason\":\"stop\"}],\"usage\":{\"total_tokens\":7}}\r\r", "data: [DONE]\n\n").as_bytes().to_vec() }
    #[test]
    fn every_byte_split_preserves_utf8_crlf_multiline_events_and_reasoning() {
        let bytes = stream();
        for split in 0..=bytes.len() {
            let mut completion = Completion::default(); completion.push(&bytes[..split]).unwrap(); completion.push(&bytes[split..]).unwrap();
            assert_eq!(completion.text, "中文 $x_1$$"); assert_eq!(completion.reasoning, "分析 α"); assert_eq!(completion.complete().unwrap()["usage"]["total_tokens"], 7);
        }
        let mut completion = Completion::default(); for byte in bytes { completion.push(&[byte]).unwrap(); } assert!(completion.complete().is_ok());
    }
    #[test]
    fn explicit_duplicate_event_ids_are_ignored_but_equal_tokens_are_not() {
        let mut c = Completion::default();
        for text in ["id: one\ndata: {\"choices\":[{\"delta\":{\"content\":\"哈\"}}]}\n\n", "id: one\ndata: {\"choices\":[{\"delta\":{\"content\":\"哈\"}}]}\n\n", "data: {\"choices\":[{\"delta\":{\"content\":\"哈\"}}]}\n\n"] { c.push(text.as_bytes()).unwrap(); }
        assert_eq!(c.text, "哈哈");
    }
    #[test]
    fn truncated_invalid_error_and_thinking_only_streams_never_complete() {
        for data in [
            "data: [DONE]\n\n",
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"only thought\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"partial\"}}]}\n\n",
        ] {
            let mut c = Completion::default(); c.push(data.as_bytes()).unwrap(); assert!(c.complete().is_err());
        }
        for data in ["event: error\n\n", "event: error\ndata: private-key-should-not-echo\n\n", "data: {\"error\":\"private-key-should-not-echo\"}\n\n", "data: broken\n\n", "data: {\"choices\":[{\"delta\":{\"content\":123}}]}\n\n", "data: {\"choices\":[{\"finish_reason\":\"length\"}]}\n\n"] {
            let mut c = Completion::default(); let error = c.push(data.as_bytes()).err().unwrap(); assert!(!error.contains("private-key"));
        }
    }
    #[test]
    fn compatible_gateway_variants_complete_cleanly() {
        // 1. 仅含 usage 且省略 choices 的尾包 + 大写 STOP + 漏发末尾空行
        let mut c = Completion::default();
        let payload = concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":[{\"type\":\"text\",\"text\":\"译文\"}]}}]}\n\n",
            "data: {\"usage\":{\"total_tokens\":9}}\n\n",
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"STOP\"}]}"
        );
        c.push(payload.as_bytes()).unwrap();
        c.finish_eof().unwrap();
        assert_eq!(c.text, "译文");
        assert_eq!(c.complete().unwrap()["usage"]["total_tokens"], 9);
        assert!(c.confirm_chat().is_ok());

        // 2. 发完正文后仅发送 [DONE]（无 finish_reason）
        let mut done_only = Completion::default();
        done_only.push(b"data: {\"choices\":[{\"delta\":{\"content\":\"OK\"}}]}\n\ndata: [DONE]\n\n").unwrap();
        assert!(done_only.complete().is_ok());
        assert!(done_only.confirm_chat().is_ok());
    }
}
