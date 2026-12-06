use crate::{ai_http, secrets::Secret};
use serde_json::Value;
use std::{collections::HashSet, sync::atomic::AtomicBool, time::Duration};

const FORBIDDEN_ENDPOINT_SUFFIXES: [&str; 3] = ["/chat/completions", "/responses", "/models"];

/// 规范化 OpenAI 兼容服务的 Base URL，并拒绝控制字符、占位符及完整端点路径。
pub fn normalize_base_url(raw: &str) -> Result<url::Url, String> {
    if raw.trim_matches(' ').chars().any(char::is_control) || raw.contains(['{', '}']) ||
        raw.to_ascii_lowercase().contains("%7bworkspaceid%7d") {
        return Err("请填写 Base URL，例如 https://api.example.com/v1，而不是含占位符或非法字符的地址。".into());
    }
    let url = ai_http::service_base_url(raw)?;
    if FORBIDDEN_ENDPOINT_SUFFIXES
        .iter()
        .any(|suffix| url.path().ends_with(suffix))
    {
        return Err("请填写 Base URL，例如 https://api.deepseek.com，而不是完整请求路径。".into());
    }
    Ok(url)
}

/// 在规范化后的 Base URL 后拼接相对端点（如 `models` 或 `chat/completions`）。
pub fn endpoint_url(base: &url::Url, endpoint: &str) -> Result<url::Url, String> {
    let base = base.as_str().trim_end_matches('/');
    let endpoint = endpoint.trim_start_matches('/');
    url::Url::parse(&format!("{base}/{endpoint}")).map_err(|_| "API 请求地址无效。".into())
}

/// 构造结构化 HTTP 鉴权请求头列表；当 `auth == "none"` 时返回空列表。
pub fn auth_headers(auth: &str, secret: Option<&Secret>) -> Result<Vec<(&'static str, String)>, String> {
    if auth == "none" {
        return Ok(Vec::new());
    }
    let key = std::str::from_utf8(&secret.ok_or("未配置密钥")?.0).map_err(|_| "密钥编码无效")?;
    Ok(match auth {
        "api-key" => vec![("api-key", key.to_owned())],
        "anthropic" => vec![
            ("anthropic-version", "2023-06-01".to_owned()),
            ("x-api-key", key.to_owned()),
        ],
        "google-key" => vec![("x-goog-api-key", key.to_owned())],
        "azure-key" => vec![("Ocp-Apim-Subscription-Key", key.to_owned())],
        "deepl-key" => vec![("Authorization", format!("DeepL-Auth-Key {key}"))],
        _ => vec![("Authorization", format!("Bearer {key}"))],
    })
}

/// 构造 HTTP 鉴权头行（以 `\r\n` 结尾）；当 `auth == "none"` 时返回 `Ok(None)`。
#[cfg_attr(not(test), allow(dead_code))]
pub fn auth_header(auth: &str, secret: Option<&Secret>) -> Result<Option<String>, String> {
    let headers = auth_headers(auth, secret)?;
    if headers.is_empty() {
        return Ok(None);
    }
    let mut out = String::new();
    for (name, value) in headers {
        out.push_str(name);
        out.push_str(": ");
        out.push_str(&value);
        out.push_str("\r\n");
    }
    Ok(Some(out))
}

/// 判断 OpenAI 兼容接口的 finish_reason 是否为正常结束（大小写无关）。
pub fn is_normal_finish_reason(reason: &str) -> bool {
    matches!(
        reason.trim().to_ascii_lowercase().as_str(),
        "stop" | "end_turn" | "eos" | "stop_sequence"
    )
}

/// 从 OpenAI 兼容响应的 content/reasoning 字段提取文本，兼容 string、null 及 text 片段数组。
pub fn extract_text_content(value: &Value) -> Result<String, ()> {
    match value {
        Value::Null => Ok(String::new()),
        Value::String(text) => Ok(text.clone()),
        Value::Array(items) => {
            let mut out = String::new();
            for item in items {
                match item {
                    Value::String(text) => out.push_str(text),
                    Value::Object(map) => {
                        let kind = map.get("type").and_then(Value::as_str);
                        if kind.is_none_or(|k| matches!(k, "text" | "output_text")) {
                            if let Some(text) = map.get("text").and_then(Value::as_str) {
                                out.push_str(text);
                            }
                        }
                    }
                    _ => return Err(()),
                }
            }
            Ok(out)
        }
        _ => Err(()),
    }
}

/// 统一映射 OpenAI 兼容接口的常见 HTTP 状态码为中文错误提示（不回显响应体）。
pub fn check_http_status(status: u32) -> Result<(), String> {
    if (200..=299).contains(&status) {
        return Ok(());
    }
    Err(diagnose_http_error(status, &[], "", None, None))
}

/// 结合请求 URL、所用鉴权方式、响应头及脱敏后的结构化错误码生成可读中文诊断（绝不回显原始响应体或密钥）。
pub fn check_http_response_for_auth(
    url: Option<&url::Url>,
    auth: Option<&str>,
    response: &ai_http::Response,
) -> Result<(), String> {
    if (200..=299).contains(&response.status) {
        return Ok(());
    }
    Err(diagnose_http_error_detailed(
        response.status,
        &response.body,
        &response.content_type,
        url,
        response.location.as_deref(),
        auth,
        response.www_authenticate.as_deref(),
    ))
}

fn looks_like_missing_v1(url: Option<&url::Url>) -> bool {
    let Some(url) = url else { return false };
    let host = url.host_str().unwrap_or_default();
    // DeepSeek、智谱(paas/v4)、火山方舟(api/v3) 等官方路径不强制要求 /v1
    if matches!(host, "api.deepseek.com" | "open.bigmodel.cn" | "ark.cn-beijing.volces.com") {
        return false;
    }
    let path = url.path().to_ascii_lowercase();
    !path.contains("/v1/") && !path.contains("/v2/") && !path.contains("/v3/") && !path.contains("/v4/") && !path.contains("/v1beta/")
}

fn redirect_hint(url: Option<&url::Url>, location: Option<&str>) -> Option<&'static str> {
    let (Some(base), Some(loc)) = (url, location) else { return None };
    let target = base.join(loc).ok()?;
    if target.scheme() == base.scheme() && target.host_str() == base.host_str() && target.port_or_known_default() == base.port_or_known_default() {
        let base_path = base.path().to_ascii_lowercase();
        let target_path = target.path().to_ascii_lowercase();
        if !base_path.contains("/v1/") && target_path.contains("/v1/") {
            return Some("目标路径包含 /v1");
        }
        return Some("同源路径发生了重定向");
    }
    None
}

fn classify_error_hint(
    status: u32,
    body: &[u8],
    content_type: &str,
    auth: Option<&str>,
    www_authenticate: Option<&str>,
) -> Option<&'static str> {
    let ct = content_type.to_ascii_lowercase();
    let lower_raw = String::from_utf8_lossy(&body[..body.len().min(4096)]).to_ascii_lowercase();
    if status == 403
        && (ct.contains("text/html")
            || lower_raw.contains("cloudflare")
            || lower_raw.contains("cf-ray")
            || lower_raw.contains("attention required")
            || lower_raw.contains("just a moment"))
    {
        return Some("waf");
    }
    let value = serde_json::from_slice::<Value>(body).ok();
    let code = value
        .as_ref()
        .and_then(|v| v["error"]["code"].as_str().or_else(|| v["code"].as_str()))
        .unwrap_or_default()
        .to_ascii_lowercase();
    let err_type = value
        .as_ref()
        .and_then(|v| v["error"]["type"].as_str().or_else(|| v["type"].as_str()))
        .unwrap_or_default()
        .to_ascii_lowercase();
    let param = value
        .as_ref()
        .and_then(|v| v["error"]["param"].as_str().or_else(|| v["param"].as_str()))
        .unwrap_or_default()
        .to_ascii_lowercase();
    let message = value
        .as_ref()
        .and_then(|v| {
            v["error"]["message"]
                .as_str()
                .or_else(|| v["message"].as_str())
                .or_else(|| v["detail"].as_str())
        })
        .unwrap_or_default()
        .to_ascii_lowercase();
    let www_auth = www_authenticate.unwrap_or_default().to_ascii_lowercase();

    // 401 细分：优先区分鉴权头方式不匹配、模型/渠道权限受限、余额不足、密钥过期与密钥无效。
    if status == 401 {
        let header_mismatch_by_www_auth = (www_auth.contains("bearer")
            && matches!(auth, Some("api-key" | "anthropic" | "none")))
            || (www_auth.contains("api-key") && matches!(auth, Some("bearer" | "none")));
        if header_mismatch_by_www_auth
            || matches!(
                code.as_str(),
                "missing_api_key" | "invalid_auth_header" | "missing_authorization"
            )
            || matches!(
                err_type.as_str(),
                "missing_api_key" | "invalid_auth_header" | "missing_authorization"
            )
            || message.contains("missing authorization")
            || message.contains("authorization header")
            || message.contains("no api key provided")
            || message.contains("didn't provide an api key")
            || message.contains("did not provide an api key")
            || message.contains("missing api key")
            || message.contains("invalid authentication header")
            || message.contains("expected bearer")
            || message.contains("x-api-key")
            || message.contains("api-key header")
            || message.contains("缺少授权")
            || message.contains("缺少认证")
            || message.contains("未提供 api")
            || message.contains("鉴权头")
        {
            return Some("auth_header_mismatch");
        }
        if matches!(
            code.as_str(),
            "model_not_found"
                | "model_not_allowed"
                | "insufficient_permissions"
                | "permission_denied"
                | "channel_not_available"
                | "token_not_authorized"
        ) || matches!(
            err_type.as_str(),
            "permission_error" | "insufficient_permissions" | "model_not_allowed"
        ) || message.contains("no available channel")
            || message.contains("not allowed to access")
            || message.contains("model not allowed")
            || message.contains("insufficient permissions")
            || message.contains("missing scopes")
            || message.contains("无权访问")
            || message.contains("无可用渠道")
            || message.contains("权限不足")
            || (message.contains("channel") && message.contains("model"))
            || (message.contains("group") && message.contains("model"))
            || (message.contains("分组") && message.contains("模型"))
        {
            return Some("model_or_channel_unauthorized");
        }
        if code == "insufficient_quota"
            || err_type == "insufficient_quota"
            || message.contains("insufficient_quota")
            || message.contains("quota")
            || message.contains("balance")
            || message.contains("credit")
            || message.contains("额度")
            || message.contains("余额")
        {
            return Some("quota");
        }
        if matches!(
            code.as_str(),
            "expired_api_key" | "token_expired" | "key_expired" | "revoked_api_key"
        ) || message.contains("expired")
            || message.contains("revoked")
            || message.contains("disabled")
            || message.contains("已过期")
            || message.contains("已禁用")
            || message.contains("已失效")
        {
            return Some("expired_key");
        }
        if matches!(
            code.as_str(),
            "invalid_api_key" | "invalid_token" | "incorrect_api_key"
        ) || err_type == "authentication_error"
            || message.contains("invalid api key")
            || message.contains("incorrect api key")
            || message.contains("invalid_api_key")
            || message.contains("invalid token")
            || message.contains("api key not valid")
            || message.contains("无效的令牌")
            || message.contains("密钥无效")
        {
            return Some("invalid_key");
        }
        return None;
    }

    if code == "unsupported_country_region_territory"
        || message.contains("country, region, or territory")
        || message.contains("region not supported")
        || message.contains("unsupported region")
    {
        return Some("region_blocked");
    }
    if code == "model_not_found"
        || err_type == "model_not_found"
        || (message.contains("model")
            && (message.contains("not found")
                || message.contains("does not exist")
                || message.contains("invalid model")
                || message.contains("not supported")
                || message.contains("no available channel")))
    {
        return Some("model_not_found");
    }
    if code == "insufficient_quota"
        || err_type == "insufficient_quota"
        || message.contains("insufficient_quota")
        || message.contains("quota")
        || message.contains("balance")
        || message.contains("credit")
    {
        return Some("quota");
    }
    if code == "context_length_exceeded"
        || message.contains("context length")
        || message.contains("maximum context")
        || message.contains("too many tokens")
    {
        return Some("context_length");
    }
    if param == "max_tokens"
        || (message.contains("max_tokens") && message.contains("max_completion_tokens"))
    {
        return Some("max_tokens_unsupported");
    }
    if param == "max_completion_tokens" || message.contains("max_completion_tokens") {
        return Some("max_completion_tokens_unsupported");
    }
    if param == "thinking" || message.contains("thinking") {
        return Some("thinking_unsupported");
    }
    if param == "stream"
        || (message.contains("stream")
            && (message.contains("not supported")
                || message.contains("unsupported")
                || message.contains("invalid")))
    {
        return Some("stream_unsupported");
    }
    if param == "messages" && message.contains("system")
        || (message.contains("system")
            && (message.contains("not supported") || message.contains("not allowed")))
    {
        return Some("system_role_unsupported");
    }
    if code == "invalid_api_key"
        || err_type == "authentication_error"
        || message.contains("invalid api key")
        || message.contains("incorrect api key")
    {
        return Some("invalid_key");
    }
    None
}

pub fn diagnose_http_error(
    status: u32,
    body: &[u8],
    content_type: &str,
    url: Option<&url::Url>,
    location: Option<&str>,
) -> String {
    diagnose_http_error_detailed(status, body, content_type, url, location, None, None)
}

pub fn diagnose_http_error_detailed(
    status: u32,
    body: &[u8],
    content_type: &str,
    url: Option<&url::Url>,
    location: Option<&str>,
    auth: Option<&str>,
    www_authenticate: Option<&str>,
) -> String {
    let hint = classify_error_hint(status, body, content_type, auth, www_authenticate);
    match status {
        300..=399 => match redirect_hint(url, location) {
            Some(detail) => format!("接口返回重定向（{detail}），已阻止凭据转发；请核对 Base URL。"),
            None => "接口返回重定向，已阻止凭据转发；请核对 Base URL。".into(),
        },
        400 => match hint {
            Some("model_not_found") => "400：模型名称无效或当前渠道不可用，请核对模型名称。".into(),
            Some("max_tokens_unsupported") => "400：所选模型不支持 max_tokens（要求 max_completion_tokens），请检查模型配置。".into(),
            Some("max_completion_tokens_unsupported") => "400：当前接口不支持 max_completion_tokens 参数，请核对服务与模型设置。".into(),
            Some("thinking_unsupported") => "400：当前接口或模型不支持 thinking 参数，请核对服务设置。".into(),
            Some("stream_unsupported") => "400：当前接口或模型不支持流式输出，请在服务设置中关闭流式输出后重试。".into(),
            Some("system_role_unsupported") => "400：所选模型或网关不支持 system 角色消息，请更换模型或检查网关配置。".into(),
            Some("context_length") => "400：输入内容超出模型上下文长度上限，请缩短选区或减少历史对话。".into(),
            Some("quota") => "400：账户余额或额度不足，请检查 API 账户状态。".into(),
            _ => "400：请求参数被服务拒绝；请核对 Base URL、模型名称与服务兼容设置。".into(),
        },
        401 => match hint {
            Some("auth_header_mismatch") => "401：鉴权方式或请求头格式不匹配，请切换鉴权方式（Bearer / api-key / Anthropic）并确认已保存密钥。".into(),
            Some("model_or_channel_unauthorized") => "401：当前密钥无权访问所选模型或渠道，请检查令牌权限、分组配置或切换模型。".into(),
            Some("quota") => "401：账户额度或余额不足，请检查 API 账户余额与令牌配额。".into(),
            Some("expired_key") => "401：API 密钥已过期、被禁用或已失效，请在服务商后台检查并更新密钥。".into(),
            Some("invalid_key") => "401：API 密钥无效，请重新核对并保存密钥。".into(),
            _ => "401：密钥无效或已过期，请检查 API 密钥及鉴权方式（Bearer / api-key）。".into(),
        },
        403 => match hint {
            Some("waf") => "403：请求被目标站点防火墙（如 Cloudflare / WAF）拦截，请检查地址、代理节点或更换网关。".into(),
            Some("region_blocked") => "403：当前地区或网络节点不受该服务支持，请检查代理节点或更换服务。".into(),
            Some("model_not_found") => "403：当前密钥无权访问所选模型，请核对模型权限或切换模型。".into(),
            Some("quota") => "403：当前账户额度或权限受限，请检查 API 账户余额与权限。".into(),
            _ => "403：当前密钥没有访问权限，请检查账户权限、地区限制或站点防火墙。".into(),
        },
        404 => match hint {
            Some("model_not_found") => "404：未找到所选模型，请核对模型名称或重新读取模型列表。".into(),
            _ if looks_like_missing_v1(url) => "404：未找到接口或模型。多数第三方 OpenAI 兼容服务需要在 Base URL 末尾加上 /v1，同时请核对模型名称。".into(),
            _ => "404：未找到接口或模型，请核对 Base URL 和模型名称。".into(),
        },
        429 => match hint {
            Some("quota") => "429：账户额度或余额不足；未自动重试，请检查账户用量。".into(),
            _ => "429：请求受限或额度不足；未自动重试，请稍后手动重试。".into(),
        },
        code => format!("服务返回 HTTP {code}；请检查地址、模型与账户。未自动重试。"),
    }
}

/// 从 OpenAI 兼容 `/models` JSON 响应中提取去重后的模型 ID 列表（最多 500 个）。
pub fn parse_models_response(body: &[u8]) -> Result<Vec<String>, String> {
    let value: Value =
        serde_json::from_slice(body).map_err(|_| "无法读取模型列表，请手动填写模型名称。")?;
    let data = value["data"]
        .as_array()
        .ok_or("当前接口不支持模型列表，请手填模型。")?;
    let mut seen = HashSet::new();
    Ok(data
        .iter()
        .filter_map(|item| item["id"].as_str())
        .filter(|id| !id.trim().is_empty() && id.len() <= 256 && seen.insert(*id))
        .take(500)
        .map(str::to_owned)
        .collect())
}

/// 拉取 OpenAI 兼容服务的 `/models` 列表。
pub fn fetch_models(
    base: &url::Url,
    auth: &str,
    secret: Option<&Secret>,
    cancel: &AtomicBool,
    timeout: Duration,
) -> Result<Vec<String>, String> {
    let url = endpoint_url(base, "models")?;
    let response = ai_http::request(&url, auth, secret, None, cancel, timeout)?;
    if matches!(response.status, 404 | 405 | 501) {
        if response.status == 404 && looks_like_missing_v1(Some(&url)) {
            return Err("404：未找到模型列表接口。多数第三方兼容服务需要在 Base URL 末尾加上 /v1，请核对地址或手动填写模型名称。".into());
        }
        return Err("此服务未提供模型列表，请手动填写模型名称。".into());
    }
    check_http_response_for_auth(Some(&url), Some(auth), &response)?;
    parse_models_response(&response.body)
}

/// 归一化 OpenAI 兼容响应中的 `usage` 字段，统一输出 `input_tokens` / `output_tokens`。
pub fn normalize_usage(value: &Value) -> Value {
    if !value.is_object() {
        return Value::Null;
    }
    serde_json::json!({
        "input_tokens": value["prompt_tokens"].as_u64(),
        "output_tokens": value["completion_tokens"].as_u64()
    })
}

/// 解析非流式 OpenAI 兼容 Chat Completions JSON 响应，返回 `(正文, 模型名, 归一化 usage)`。
pub fn parse_chat_reply(body: &[u8]) -> Result<(String, String, Value), String> {
    let value: Value = serde_json::from_slice(body).map_err(|_| "API 返回了无法识别的回复格式。")?;
    let choice = value["choices"].get(0).ok_or("API 回复缺少正文。")?;
    if let Some(reason) = choice["finish_reason"].as_str().map(str::trim).filter(|r| !r.is_empty()) {
        let lower = reason.to_ascii_lowercase();
        if !is_normal_finish_reason(&lower) {
            return Err(match lower.as_str() {
                "length" | "max_tokens" => "API 回复被截断，请缩短上下文后重试。",
                "content_filter" | "safety" | "recitation" => "API 服务过滤了回复。",
                _ => "API 回复未正常结束。",
            }
            .into());
        }
    }
    let text = extract_text_content(&choice["message"]["content"])
        .map_err(|_| "API 返回了无法识别的正文格式。")?;
    if text.trim().is_empty() {
        return Err("API 回复缺少正文。".into());
    }
    let model = value["model"]
        .as_str()
        .filter(|name| name.len() <= 256)
        .unwrap_or("");
    Ok((text, model.into(), normalize_usage(&value["usage"])))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_base_url_accepts_https_and_local_http_and_rejects_full_endpoints() {
        let normalized = normalize_base_url(" HTTPS://Example.com/v1/ ").unwrap();
        assert_eq!(normalized.as_str(), "https://example.com/v1");
        assert_eq!(
            endpoint_url(&normalized, "chat/completions").unwrap().as_str(),
            "https://example.com/v1/chat/completions"
        );
        assert_eq!(
            endpoint_url(&normalized, "/models").unwrap().as_str(),
            "https://example.com/v1/models"
        );
        assert!(normalize_base_url("http://127.0.0.1:4001/v1").is_ok());

        for bad in [
            "http://example.com/v1",
            "https://user:pass@example.com/v1",
            "https://example.com/v1?key=secret",
            "https://example.com/v1/chat/completions",
            "https://example.com/v1/responses",
            "https://example.com/v1/models",
            "https://{WorkspaceId}.example.com/v1",
            "https://example.com/v1\n",
        ] {
            assert!(normalize_base_url(bad).is_err(), "should reject {bad}");
        }
    }

    #[test]
    fn auth_header_formats_supported_modes_without_leaking_missing_secret() {
        assert_eq!(auth_header("none", None).unwrap(), None);
        assert!(auth_header("bearer", None).is_err());
        let secret = Secret(b"sk-test".to_vec());
        assert_eq!(
            auth_header("bearer", Some(&secret)).unwrap().as_deref(),
            Some("Authorization: Bearer sk-test\r\n")
        );
        assert_eq!(
            auth_header("api-key", Some(&secret)).unwrap().as_deref(),
            Some("api-key: sk-test\r\n")
        );
        assert_eq!(
            auth_header("anthropic", Some(&secret)).unwrap().as_deref(),
            Some("anthropic-version: 2023-06-01\r\nx-api-key: sk-test\r\n")
        );
    }

    #[test]
    fn status_mapping_and_model_parsing_deduplicate_and_filter_invalid_entries() {
        assert!(check_http_status(200).is_ok());
        for code in [302, 401, 403, 404, 429, 500] {
            assert!(check_http_status(code).is_err(), "status {code}");
        }
        let body = br#"{"data":[{"id":"m1"},{"id":"m1"},{"id":"   "},{"name":"missing"},{"id":"m2"}]}"#;
        assert_eq!(parse_models_response(body).unwrap(), vec!["m1", "m2"]);
        assert!(parse_models_response(br#"{"models":[]}"#).is_err());

        // 脱敏诊断测试：精准分类 400/403/404/3xx 且绝不回显密钥或原始响应内容
        let no_v1 = url::Url::parse("https://relay.example.com/chat/completions").unwrap();
        let err_404 = diagnose_http_error(404, br#"{"error":{"message":"sk-secret-leak"}}"#, "application/json", Some(&no_v1), None);
        assert!(err_404.contains("/v1") && !err_404.contains("sk-secret-leak"));

        let err_403_waf = diagnose_http_error(403, b"<html><title>Just a moment...</title>Cloudflare sk-secret-leak</html>", "text/html", Some(&no_v1), None);
        assert!(err_403_waf.contains("Cloudflare") && !err_403_waf.contains("sk-secret-leak"));

        let err_400_tokens = diagnose_http_error(400, br#"{"error":{"param":"max_tokens","message":"Use max_completion_tokens; sk-secret-leak"}}"#, "application/json", Some(&no_v1), None);
        assert!(err_400_tokens.contains("max_completion_tokens") && !err_400_tokens.contains("sk-secret-leak"));

        let err_301 = diagnose_http_error(301, b"", "text/plain", Some(&no_v1), Some("https://relay.example.com/v1/chat/completions"));
        assert!(err_301.contains("/v1"));

        // 401 细分脱敏诊断测试：区分鉴权头不匹配、模型/渠道无权、过期、额度与无效密钥，且绝不回显原始正文
        let err_401_header = diagnose_http_error_detailed(
            401,
            br#"{"error":{"message":"You didn't provide an API key in Authorization header; secret-leak"}}"#,
            "application/json",
            Some(&no_v1),
            None,
            Some("api-key"),
            Some("Bearer realm=\"api\""),
        );
        assert!(err_401_header.contains("鉴权方式") && !err_401_header.contains("secret-leak"));

        let err_401_www_only = diagnose_http_error_detailed(
            401,
            br#"{"error":{"message":"unauthorized secret-leak"}}"#,
            "application/json",
            Some(&no_v1),
            None,
            Some("api-key"),
            Some("Bearer"),
        );
        assert!(err_401_www_only.contains("鉴权方式") && !err_401_www_only.contains("secret-leak"));

        let err_401_channel = diagnose_http_error_detailed(
            401,
            br#"{"error":{"message":"No available channel for model gpt-5; secret-leak"}}"#,
            "application/json",
            Some(&no_v1),
            None,
            Some("bearer"),
            None,
        );
        assert!(err_401_channel.contains("无权访问") && !err_401_channel.contains("secret-leak"));

        let err_401_expired = diagnose_http_error_detailed(
            401,
            br#"{"error":{"code":"token_expired","message":"API key expired; secret-leak"}}"#,
            "application/json",
            Some(&no_v1),
            None,
            Some("bearer"),
            None,
        );
        assert!(err_401_expired.contains("已过期") && !err_401_expired.contains("secret-leak"));

        let err_401_invalid = diagnose_http_error_detailed(
            401,
            br#"{"error":{"code":"invalid_api_key","message":"Incorrect API key provided: secret-leak"}}"#,
            "application/json",
            Some(&no_v1),
            None,
            Some("bearer"),
            None,
        );
        assert!(err_401_invalid.contains("密钥无效") && !err_401_invalid.contains("secret-leak"));

        let err_400_stream = diagnose_http_error(
            400,
            br#"{"error":{"param":"stream","message":"stream is not supported; secret-leak"}}"#,
            "application/json",
            Some(&no_v1),
            None,
        );
        assert!(err_400_stream.contains("流式") && !err_400_stream.contains("secret-leak"));

        let err_403_region = diagnose_http_error(
            403,
            br#"{"error":{"code":"unsupported_country_region_territory","message":"Country, region, or territory not supported; secret-leak"}}"#,
            "application/json",
            Some(&no_v1),
            None,
        );
        assert!(err_403_region.contains("地区") && !err_403_region.contains("secret-leak"));

        assert!(is_normal_finish_reason("STOP"));
        assert!(is_normal_finish_reason("end_turn"));
        assert!(!is_normal_finish_reason("length"));
        assert_eq!(extract_text_content(&serde_json::json!([{"type":"text","text":"你好"},{"type":"text","text":"世界"}])).unwrap(), "你好世界");
        assert!(extract_text_content(&serde_json::json!(123)).is_err());
    }

    #[test]
    fn non_streaming_chat_uses_answer_text_and_normalizes_usage() {
        let (text, model, usage) = parse_chat_reply(
            br#"{"model":"mock","choices":[{"finish_reason":"stop","message":{"content":"Answer","reasoning_content":"hidden"}}],"usage":{"prompt_tokens":4,"completion_tokens":2}}"#,
        )
        .unwrap();
        assert_eq!(text, "Answer");
        assert_eq!(model, "mock");
        assert_eq!(usage["input_tokens"], 4);
        assert_eq!(usage["output_tokens"], 2);
        assert!(
            parse_chat_reply(br#"{"choices":[{"finish_reason":"tool_calls","message":{"content":"ignored"}}]}"#)
                .is_err()
        );
    }
}
