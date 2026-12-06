// Chat Completions SSE 事件状态机（底层 SSE 字节拆帧统一由 `ai_http` 中的 `eventsource-stream` 完成）。
use crate::openai_compat;
use serde_json::{json, Value};
use std::collections::HashSet;

#[derive(Default)]
pub struct Completion {
    ids: HashSet<String>,
    finished: Option<String>,
    done: bool,
    pub text: String,
    pub reasoning: String,
    pub model: String,
    pub usage: Option<Value>,
}

#[derive(Default)]
pub struct Delta {
    pub content: String,
    pub reasoning: String,
}

impl Completion {
    pub fn is_done(&self) -> bool {
        self.done
    }

    fn properly_ended(&self) -> bool {
        self.finished.as_deref() == Some("stop") || (self.done && !self.text.trim().is_empty())
    }

    /// 消费由 `eventsource-stream` 拆出的单条标准 SSE 事件。
    pub fn push_event(&mut self, event: &str, id: Option<&str>, data: &str) -> Result<Delta, String> {
        let mut delta = Delta::default();
        if self.done {
            return Ok(delta);
        }
        if data.len() > 512 * 1024 {
            return Err("流式事件超过大小限制。".into());
        }
        if event == "error" {
            return Err("服务发送了流式错误；当前内容未完成，请手动重试。".into());
        }
        if data.is_empty() || matches!(event, "ping" | "heartbeat") {
            return Ok(delta);
        }
        if let Some(id) = id.filter(|s| !s.is_empty()) {
            if !self.ids.insert(id.to_owned()) {
                return Ok(delta);
            }
            if self.ids.len() > 32768 {
                return Err("流式事件标识过多。".into());
            }
        }
        if data.trim() == "[DONE]" {
            self.done = true;
            return Ok(delta);
        }
        let value: Value =
            serde_json::from_str(data).map_err(|_| "流式事件不是有效 JSON；当前内容未完成。")?;
        if value.get("error").is_some() {
            return Err("服务发送了流式错误；当前内容未完成，请手动重试。".into());
        }
        if let Some(model) = value["model"].as_str().filter(|s| s.len() <= 256) {
            self.model = model.into();
        }
        if value["usage"].is_object() {
            self.usage = Some(value["usage"].clone());
        }
        // 许多兼容接口在最后一个仅含 usage 或元数据的事件中会省略 choices 或将其置为 null。
        let Some(choices) = value["choices"].as_array() else {
            return Ok(delta);
        };
        for choice in choices {
            if choice["index"].as_u64().unwrap_or(0) != 0 {
                continue;
            }
            let content = openai_compat::extract_text_content(&choice["delta"]["content"])
                .map_err(|_| "流式正文类型无效，当前回复未完成。")?;
            let reasoning_raw = if !choice["delta"]["reasoning_content"].is_null() {
                &choice["delta"]["reasoning_content"]
            } else {
                &choice["delta"]["reasoning"]
            };
            let reasoning = openai_compat::extract_text_content(reasoning_raw)
                .map_err(|_| "流式正文类型无效，当前回复未完成。")?;
            if self.finished.is_some() && (!content.is_empty() || !reasoning.is_empty()) {
                return Err("服务在结束事件后继续返回正文，当前回复未完成。".into());
            }
            self.text.push_str(&content);
            delta.content.push_str(&content);
            self.reasoning.push_str(&reasoning);
            delta.reasoning.push_str(&reasoning);
            if self.text.len() + self.reasoning.len() > 2 * 1024 * 1024 {
                return Err("流式回复超过大小限制。".into());
            }
            if let Some(reason) = choice["finish_reason"]
                .as_str()
                .map(str::trim)
                .filter(|r| !r.is_empty())
            {
                let lower = reason.to_ascii_lowercase();
                if openai_compat::is_normal_finish_reason(&lower) {
                    self.finished = Some("stop".into());
                } else {
                    return Err(match lower.as_str() {
                        "length" | "max_tokens" => "输出被截断，请缩短上下文后重试。",
                        "content_filter" | "safety" | "recitation" => "输出被服务过滤。",
                        _ => "流式响应异常结束。",
                    }
                    .into());
                }
            }
        }
        Ok(delta)
    }

    pub fn complete(&self) -> Result<Value, String> {
        if !self.properly_ended() {
            return Err("流式连接中断或未正常结束；当前内容未完成，可切换非流式后手动重试。".into());
        }
        if self.text.trim().is_empty() {
            return Err("未得到正式译文，只有思考内容或空响应。".into());
        }
        Ok(json!({
            "model": self.model,
            "choices": [{
                "finish_reason": "stop",
                "message": { "content": self.text, "reasoning_content": self.reasoning }
            }],
            "usage": self.usage
        }))
    }

    pub fn confirm_chat(&self) -> Result<(), String> {
        // 兼容发完终态 stop 即断连，或发完正文后仅发送 [DONE] 的第三方网关。
        if !self.properly_ended() {
            return Err("API 流式回复未正常结束。可在 AI设置中关闭流式输出后手动重试。".into());
        }
        if self.text.trim().is_empty() {
            return Err("API 没有返回正文。".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn events_preserve_utf8_reasoning_and_usage() {
        let mut c = Completion::default();
        c.push_event("", Some("1"), r#"{"choices":[{"delta":{"reasoning_content":"分析 α"}}]}"#)
            .unwrap();
        c.push_event(
            "",
            None,
            r#"{"model":"actual","choices":[{"index":0,"delta":{"content":"中文 $x_1$"}}]}"#,
        )
        .unwrap();
        c.push_event(
            "",
            None,
            r#"{"choices":[{"delta":{"content":"$"},"finish_reason":"stop"}],"usage":{"total_tokens":7}}"#,
        )
        .unwrap();
        c.push_event("", None, "[DONE]").unwrap();
        assert_eq!(c.text, "中文 $x_1$$");
        assert_eq!(c.reasoning, "分析 α");
        assert_eq!(c.complete().unwrap()["usage"]["total_tokens"], 7);
    }

    #[test]
    fn explicit_duplicate_event_ids_are_ignored_but_equal_tokens_are_not() {
        let mut c = Completion::default();
        c.push_event("", Some("one"), r#"{"choices":[{"delta":{"content":"哈"}}]}"#)
            .unwrap();
        c.push_event("", Some("one"), r#"{"choices":[{"delta":{"content":"哈"}}]}"#)
            .unwrap();
        c.push_event("", None, r#"{"choices":[{"delta":{"content":"哈"}}]}"#)
            .unwrap();
        assert_eq!(c.text, "哈哈");
    }

    #[test]
    fn truncated_invalid_error_and_thinking_only_streams_never_complete() {
        let mut empty_done = Completion::default();
        empty_done.push_event("", None, "[DONE]").unwrap();
        assert!(empty_done.complete().is_err());

        let mut thought_only = Completion::default();
        thought_only
            .push_event(
                "",
                None,
                r#"{"choices":[{"delta":{"reasoning_content":"only thought"},"finish_reason":"stop"}]}"#,
            )
            .unwrap();
        thought_only.push_event("", None, "[DONE]").unwrap();
        assert!(thought_only.complete().is_err());

        let mut partial = Completion::default();
        partial
            .push_event("", None, r#"{"choices":[{"delta":{"content":"partial"}}]}"#)
            .unwrap();
        assert!(partial.complete().is_err());

        for (event, data) in [
            ("error", ""),
            ("error", "private-key-should-not-echo"),
            ("", r#"{"error":"private-key-should-not-echo"}"#),
            ("", "broken"),
            ("", r#"{"choices":[{"delta":{"content":123}}]}"#),
            ("", r#"{"choices":[{"finish_reason":"length"}]}"#),
        ] {
            let mut c = Completion::default();
            let error = c.push_event(event, None, data).err().unwrap();
            assert!(!error.contains("private-key"));
        }
    }

    #[test]
    fn compatible_gateway_variants_complete_cleanly() {
        // 1. 仅含 usage 且省略 choices 的尾包 + 大写 STOP + 数组形式正文
        let mut c = Completion::default();
        c.push_event(
            "",
            None,
            r#"{"choices":[{"delta":{"content":[{"type":"text","text":"译文"}]}}]}"#,
        )
        .unwrap();
        c.push_event("", None, r#"{"usage":{"total_tokens":9}}"#).unwrap();
        c.push_event("", None, r#"{"choices":[{"delta":{},"finish_reason":"STOP"}]}"#)
            .unwrap();
        assert_eq!(c.text, "译文");
        assert_eq!(c.complete().unwrap()["usage"]["total_tokens"], 9);
        assert!(c.confirm_chat().is_ok());

        // 2. 发完正文后仅发送 [DONE]（无 finish_reason）
        let mut done_only = Completion::default();
        done_only
            .push_event("", None, r#"{"choices":[{"delta":{"content":"OK"}}]}"#)
            .unwrap();
        done_only.push_event("", None, "[DONE]").unwrap();
        assert!(done_only.complete().is_ok());
        assert!(done_only.confirm_chat().is_ok());
    }
}
