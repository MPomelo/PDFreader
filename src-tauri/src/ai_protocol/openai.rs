use crate::{
    ai_registry::{AiProvider, SystemRoleMode, TokenParam},
    openai_compat,
};
use serde_json::{json, Value};

use super::{
    reasoning::{classify_reasoning_effort, is_openai_modern_token_model, EffortMode},
    MessageRole, ProtocolOutput, ProtocolRequest, RequestPurpose,
};

pub(crate) fn model_uses_max_completion_tokens(model: &str) -> bool {
    is_openai_modern_token_model(model)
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

    if req.purpose == RequestPurpose::Chat {
        if let Some(effort) = req.reasoning_effort {
            if classify_reasoning_effort(
                req.provider,
                base,
                model,
                Some(effort),
                req.chatgpt_supported_efforts,
            ) == Some(EffortMode::OpenaiCompatEffort)
            {
                body["reasoning_effort"] = json!(effort.as_str());
            }
        }
    }

    if streaming
        && req.purpose == RequestPurpose::Translation
        && is_official_endpoint(base, "api.openai.com", &["/v1"])
    {
        body["stream_options"] = json!({ "include_usage": true });
    }

    body
}


pub(super) fn parse_openai_compatible_json(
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
        openai_compat::normalize_usage(&data["usage"])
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

