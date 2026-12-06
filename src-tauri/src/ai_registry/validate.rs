use crate::{
    ai_http, openai_compat,
    translation_protocol as dedicated,
};
use std::collections::HashSet;

use super::{
    types::{
        AiModelEntry, AiProtocol, AiProvider, AiProviderCompatibility, AiProvidersConfig,
        AiSelection, AuthMode, TokenParam,
    },
    CHATGPT_OAUTH_PROVIDER_ID, MAX_MODELS_PER_PROVIDER, MAX_PROVIDERS,
};

pub(super) fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 80
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

pub(super) fn is_placeholder_host(url: &url::Url) -> bool {
    let host = url.host_str().unwrap_or_default().trim_end_matches('.');
    ["example.com", "example.net", "example.org"]
        .iter()
        .any(|domain| {
            host == *domain
                || host
                    .strip_suffix(domain)
                    .is_some_and(|prefix| prefix.ends_with('.'))
        })
        || host.ends_with(".example")
        || host.ends_with(".invalid")
}

pub(super) fn reject_placeholder_base(url: &url::Url) -> Result<(), String> {
    if is_placeholder_host(url) {
        return Err("待填写服务地址：请将示例 Base URL 改为实际服务地址。".into());
    }
    Ok(())
}

pub(super) fn normalized_region(provider: &AiProvider) -> String {
    provider
        .specialized
        .as_ref()
        .and_then(|s| s.region.as_deref())
        .map(|r| r.trim().to_ascii_lowercase())
        .filter(|r| !r.is_empty() && r != "global")
        .unwrap_or_default()
}

pub fn normalize_provider_base_url(protocol: AiProtocol, raw: &str) -> Result<url::Url, String> {
    match protocol {
        AiProtocol::ChatgptOauth => {
            url::Url::parse("https://api.openai.com/v1").map_err(|_| "ChatGPT 地址无效。".into())
        }
        AiProtocol::OpenaiCompatible | AiProtocol::OpenaiResponses => {
            openai_compat::normalize_base_url(raw)
        }
        AiProtocol::Anthropic => {
            let url = openai_compat::normalize_base_url(raw)?;
            let path = url.path().trim_end_matches('/');
            if path.ends_with("/messages") {
                return Err(
                    "请填写 Anthropic Base URL（例如 https://api.anthropic.com），而不是完整 /messages 路径。"
                        .into(),
                );
            }
            Ok(url)
        }
        AiProtocol::Ollama => {
            let mut url = openai_compat::normalize_base_url(raw)?;
            if url.scheme() != "http" {
                return Err("Ollama 本地配置须使用本机 HTTP 回环地址。".into());
            }
            if url.host_str().is_some_and(|h| h.eq_ignore_ascii_case("localhost")) {
                url.set_host(Some("127.0.0.1"))
                    .map_err(|_| "Ollama 本机地址无效。")?;
            }
            if !ai_http::is_loopback_url(&url) {
                return Err("Ollama 本地配置只允许连接回环地址（127.0.0.1 / ::1）。".into());
            }
            let path = url.path().trim_end_matches('/');
            if !path.is_empty() && path != "/v1" {
                return Err("Ollama 地址应为本机根地址（如 http://127.0.0.1:11434）。".into());
            }
            url.set_path("/");
            Ok(url)
        }
        _ => {
            let dedicated = protocol
                .to_dedicated()
                .ok_or_else(|| "不支持的服务协议。".to_string())?;
            dedicated.normalize_base(raw)
        }
    }
}

pub fn provider_binding(provider: &AiProvider) -> Result<String, String> {
    let base = normalize_provider_base_url(provider.protocol, &provider.base_url)?;
    let normalized = base.as_str().trim_end_matches('/');
    let region = normalized_region(provider);
    Ok(format!(
        "v2/provider|{}|{}|{}|{}",
        provider.id,
        normalized,
        provider.auth.as_str(),
        region
    ))
}

pub fn dedicated_settings(provider: &AiProvider) -> Option<dedicated::Settings> {
    let protocol = provider.protocol.to_dedicated()?;
    let spec = provider.specialized.as_ref();
    Some(dedicated::Settings {
        protocol,
        source_language: spec
            .and_then(|s| s.source_language.clone())
            .unwrap_or_default(),
        target_language: spec
            .and_then(|s| s.target_language.clone())
            .unwrap_or_default(),
        region: spec.and_then(|s| s.region.clone()).unwrap_or_default(),
    })
}

pub fn validate_provider(provider: &mut AiProvider) -> Result<(), String> {
    provider.name = provider.name.trim().to_owned();
    if !valid_id(&provider.id)
        || provider.preset_id.as_deref().is_some_and(|id| !valid_id(id))
        || provider.name.is_empty()
        || provider.name.len() > 160
        || provider.base_url.len() > 2048
        || provider.models.len() > MAX_MODELS_PER_PROVIDER
    {
        return Err("AI 服务配置字段无效。".into());
    }

    match provider.protocol {
        AiProtocol::ChatgptOauth => {
            if provider.id != CHATGPT_OAUTH_PROVIDER_ID {
                return Err("ChatGPT 订阅为内置系统服务，标识不可修改。".into());
            }
            provider.auth = AuthMode::None;
            provider.base_url = "https://api.openai.com/v1".into();
            provider.streaming = true;
            provider.specialized = None;
        }
        AiProtocol::OpenaiCompatible | AiProtocol::OpenaiResponses => {
            if !matches!(provider.auth, AuthMode::Bearer | AuthMode::ApiKey | AuthMode::None) {
                return Err("OpenAI 兼容服务仅支持 Bearer、api-key 或无鉴权方式。".into());
            }
            let normalized = normalize_provider_base_url(provider.protocol, &provider.base_url)?;
            provider.base_url = normalized.as_str().trim_end_matches('/').to_owned();
            provider.specialized = None;
        }
        AiProtocol::Anthropic => {
            if !matches!(
                provider.auth,
                AuthMode::Anthropic | AuthMode::Bearer | AuthMode::ApiKey | AuthMode::None
            ) {
                return Err("Anthropic 协议不支持所选鉴权方式。".into());
            }
            let normalized = normalize_provider_base_url(provider.protocol, &provider.base_url)?;
            provider.base_url = normalized.as_str().trim_end_matches('/').to_owned();
            provider.specialized = None;
        }
        AiProtocol::Ollama => {
            if provider.auth != AuthMode::None {
                return Err("Ollama 本地服务无需 API 密钥，鉴权方式须为 none。".into());
            }
            let normalized = normalize_provider_base_url(provider.protocol, &provider.base_url)?;
            provider.base_url = normalized.as_str().trim_end_matches('/').to_owned();
            provider.specialized = None;
        }
        other => {
            let dedicated_proto = other
                .to_dedicated()
                .ok_or_else(|| "不支持的服务协议。".to_string())?;
            if !dedicated_proto.accepts_auth(provider.auth.as_str()) {
                return Err("专用翻译协议与所选鉴权方式不匹配。".into());
            }
            let normalized = normalize_provider_base_url(other, &provider.base_url)?;
            provider.base_url = normalized.as_str().trim_end_matches('/').to_owned();
            if let Some(settings) = dedicated_settings(provider) {
                settings.validate()?;
            }
        }
    }

    let mut seen_models = HashSet::new();
    for model in &mut provider.models {
        model.id = model.id.trim().to_owned();
        if model.id.is_empty() || model.id.len() > 256 {
            return Err("模型标识无效（须为 1–256 字符）。".into());
        }
        if let Some(label) = &mut model.label {
            *label = label.trim().to_owned();
            if label.len() > 160 {
                return Err("模型别名过长。".into());
            }
            if label.is_empty() {
                model.label = None;
            }
        }
        if !seen_models.insert(model.id.clone()) {
            return Err("同一服务下存在重复的模型标识。".into());
        }
        if provider.protocol.is_dedicated_translation() {
            model.for_chat = false;
        }
    }

    if provider.protocol == AiProtocol::QwenMt {
        if let Some(settings) = dedicated_settings(provider) {
            if !settings.target_language.trim().is_empty() {
                for model in &provider.models {
                    if model.enabled {
                        settings.qwen_mt_pair(&model.id)?;
                    }
                }
            }
        }
    }

    Ok(())
}

pub fn validate_config(config: &mut AiProvidersConfig) -> Result<(), String> {
    if config.version != 1 || config.providers.len() > MAX_PROVIDERS {
        return Err("AI 服务配置版本或数量无效。".into());
    }
    let mut ids = HashSet::new();
    for provider in &mut config.providers {
        validate_provider(provider)?;
        if !ids.insert(provider.id.clone()) {
            return Err("AI 服务配置存在重复的服务标识。".into());
        }
    }
    if let Some(sel) = &config.default_chat {
        if !ids.contains(&sel.provider_id) || sel.model_id.len() > 256 {
            return Err("默认对话服务配置无效。".into());
        }
    }
    if let Some(sel) = &config.default_translation {
        if !ids.contains(&sel.provider_id) || sel.model_id.len() > 256 {
            return Err("默认翻译服务配置无效。".into());
        }
    }
    Ok(())
}

pub fn builtin_chatgpt_provider() -> AiProvider {
    AiProvider {
        id: CHATGPT_OAUTH_PROVIDER_ID.into(),
        name: "ChatGPT 订阅".into(),
        preset_id: Some(CHATGPT_OAUTH_PROVIDER_ID.into()),
        protocol: AiProtocol::ChatgptOauth,
        base_url: "https://api.openai.com/v1".into(),
        auth: AuthMode::None,
        enabled: true,
        streaming: true,
        models: Vec::new(),
        compatibility: None,
        specialized: None,
    }
}

pub fn default_config() -> AiProvidersConfig {
    AiProvidersConfig {
        version: 1,
        providers: vec![
            builtin_chatgpt_provider(),
            AiProvider {
                id: "deepseek".into(),
                name: "DeepSeek".into(),
                preset_id: Some("deepseek".into()),
                protocol: AiProtocol::OpenaiCompatible,
                base_url: "https://api.deepseek.com".into(),
                auth: AuthMode::Bearer,
                enabled: true,
                streaming: true,
                models: vec![AiModelEntry {
                    id: "deepseek-chat".into(),
                    label: None,
                    enabled: true,
                    for_chat: true,
                    for_translation: true,
                    reasoning: None,
                    token_param: None,
                }],
                compatibility: None,
                specialized: None,
            },
            AiProvider {
                id: "mimo".into(),
                name: "小米 MiMo".into(),
                preset_id: Some("mimo".into()),
                protocol: AiProtocol::OpenaiCompatible,
                base_url: "https://api.xiaomimimo.com/v1".into(),
                auth: AuthMode::ApiKey,
                enabled: true,
                streaming: true,
                models: vec![AiModelEntry {
                    id: "mimo-v2.6-flash".into(),
                    label: None,
                    enabled: true,
                    for_chat: true,
                    for_translation: true,
                    reasoning: None,
                    token_param: Some(TokenParam::MaxCompletionTokens),
                }],
                compatibility: Some(AiProviderCompatibility {
                    system_role_mode: None,
                    disable_thinking_on_translate: Some(true),
                    force_non_streaming: None,
                }),
                specialized: None,
            },
        ],
        default_chat: Some(AiSelection {
            provider_id: CHATGPT_OAUTH_PROVIDER_ID.into(),
            model_id: String::new(),
        }),
        default_translation: Some(AiSelection {
            provider_id: "deepseek".into(),
            model_id: "deepseek-chat".into(),
        }),
    }
}

