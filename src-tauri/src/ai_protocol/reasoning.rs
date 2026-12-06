use crate::ai_registry::{AiProtocol, AiProvider, AuthMode};
use serde::{Deserialize, Serialize};

/// 仅面向 AI 对话的思考强度分级（保守交集：不设 off/xhigh，避免不同模型间不兼容报 400）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ReasoningEffort {
    Low,
    Medium,
    High,
}

impl ReasoningEffort {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
        }
    }

    pub fn from_wire(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "low" => Some(Self::Low),
            "medium" => Some(Self::Medium),
            "high" => Some(Self::High),
            _ => None,
        }
    }
}

/// 命中严格白名单后对应的底层思考参数写入模式。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum EffortMode {
    /// OpenAI / Gemini OpenAI 兼容端点：顶层 `"reasoning_effort": "low"|"medium"|"high"`
    OpenaiCompatEffort,
    /// OpenAI Responses / ChatGPT OAuth：顶层 `"reasoning": { "effort": "low"|"medium"|"high" }`
    OpenaiResponsesEffort,
    /// Anthropic 官方 Claude 4.6+：`"thinking": { "type": "adaptive" }` + `"output_config": { "effort": ... }`
    AnthropicAdaptive,
    /// Anthropic 官方 Claude 3.7 / 4 / 4.5：`"thinking": { "type": "enabled", "budget_tokens": N }`
    AnthropicBudget,
    /// Ollama 本地明确支持字符分级的模型（如 gpt-oss）：顶层 `"think": "low"|"medium"|"high"`
    OllamaEffort,
}

pub(crate) fn anthropic_budget_tokens(effort: ReasoningEffort) -> u32 {
    match effort {
        ReasoningEffort::Low => 2048,
        ReasoningEffort::Medium => 6144,
        ReasoningEffort::High => 12288,
    }
}

fn bare_model_name(model: &str) -> String {
    model
        .trim()
        .rsplit('/')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase()
}

fn split_model_tokens(bare: &str) -> Vec<&str> {
    bare.split(|c: char| matches!(c, '-' | '.' | '_' | ':' | '@'))
        .filter(|segment| !segment.is_empty())
        .collect()
}

fn is_official_host(url: &url::Url, host: &str, allowed_paths: &[&str]) -> bool {
    let normalized_path = url.path().trim_end_matches('/');
    let path = if normalized_path.is_empty() {
        "/"
    } else {
        normalized_path
    };
    url.scheme() == "https"
        && url.host_str().is_some_and(|h| h.eq_ignore_ascii_case(host))
        && url.port().is_none()
        && allowed_paths.contains(&path)
}

fn has_non_reasoning_token(tokens: &[&str]) -> bool {
    const EXCLUDED: &[&str] = &[
        "chat",
        "audio",
        "realtime",
        "image",
        "imagen",
        "tts",
        "transcribe",
        "search",
        "embedding",
        "embed",
        "live",
        "robotics",
        "computer",
        "research",
        "veo",
        "whisper",
        "moderation",
    ];
    tokens.iter().any(|token| EXCLUDED.contains(token))
}

fn parse_small_version(token: &str) -> Option<u32> {
    // 排除 8 位日期戳（如 20250929）和年份（如 2025），仅接受合理的主次版本号。
    if token.len() > 2 || !token.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    token.parse::<u32>().ok()
}

/// 供 OpenAI 兼容层 `max_completion_tokens` 复用的现代 OpenAI 推理/GPT-5+ 家族识别。
pub(crate) fn is_openai_modern_token_model(model: &str) -> bool {
    let bare = bare_model_name(model);
    let tokens = split_model_tokens(&bare);
    let Some(&first) = tokens.first() else {
        return false;
    };
    if matches!(first, "o1" | "o3" | "o4") {
        return true;
    }
    first == "gpt"
        && tokens
            .get(1)
            .and_then(|t| parse_small_version(t))
            .is_some_and(|major| major >= 5)
}

fn is_openai_effort_model(model: &str) -> bool {
    let bare = bare_model_name(model);
    let tokens = split_model_tokens(&bare);
    let Some(&first) = tokens.first() else {
        return false;
    };
    if has_non_reasoning_token(&tokens) {
        return false;
    }
    if first == "o1" {
        // 早期 o1-mini / o1-preview 不支持 reasoning_effort，显式排除。
        if tokens
            .get(1)
            .is_some_and(|t| matches!(*t, "mini" | "preview"))
        {
            return false;
        }
        return true;
    }
    if matches!(first, "o3" | "o4") {
        return true;
    }
    first == "gpt"
        && tokens
            .get(1)
            .and_then(|t| parse_small_version(t))
            .is_some_and(|major| major >= 5)
}

fn is_gemini_effort_model(model: &str) -> bool {
    let bare = bare_model_name(model);
    let tokens = split_model_tokens(&bare);
    if tokens.first().copied() != Some("gemini") || has_non_reasoning_token(&tokens) {
        return false;
    }
    let Some(major) = tokens.get(1).and_then(|t| parse_small_version(t)) else {
        return false;
    };
    if major >= 3 {
        return true;
    }
    if major == 2 {
        let minor = tokens.get(2).and_then(|t| parse_small_version(t)).unwrap_or(0);
        return minor >= 5;
    }
    false
}

/// 解析 Claude 模型的主次版本号，兼容 `claude-sonnet-4-6`、`claude-4.6-sonnet`、`claude-sonnet-4-5-20250929` 等多种写法。
fn parse_claude_version(tokens: &[&str]) -> Option<(u32, u32)> {
    if tokens.first().copied() != Some("claude") {
        return None;
    }
    for index in 1..tokens.len() {
        if let Some(major) = parse_small_version(tokens[index]) {
            let minor = tokens
                .get(index + 1)
                .and_then(|t| parse_small_version(t))
                .unwrap_or(0);
            return Some((major, minor));
        }
    }
    None
}

fn classify_anthropic_model(model: &str) -> Option<EffortMode> {
    let bare = bare_model_name(model);
    let tokens = split_model_tokens(&bare);
    let (major, minor) = parse_claude_version(&tokens)?;
    if major >= 5 || (major == 4 && minor >= 6) {
        return Some(EffortMode::AnthropicAdaptive);
    }
    if major == 4 {
        return Some(EffortMode::AnthropicBudget);
    }
    if major == 3 && minor == 7 && tokens.contains(&"sonnet") {
        return Some(EffortMode::AnthropicBudget);
    }
    None
}

fn is_ollama_effort_model(model: &str) -> bool {
    let bare = bare_model_name(model);
    let without_tag = bare.split(':').next().unwrap_or_default();
    let tokens = split_model_tokens(without_tag);
    tokens.first().copied() == Some("gpt") && tokens.get(1).copied() == Some("oss")
}

/// 严格白名单判定：仅对明确支持 low/medium/high 分级的官方协议、鉴权与模型返回对应写入模式。
/// 对 ChatGPT OAuth 订阅，若服务端目录提供了 `supported_reasoning_levels`，优先按服务端声明校验。
pub(crate) fn classify_reasoning_effort(
    provider: &AiProvider,
    base: &url::Url,
    model: &str,
    requested_effort: Option<ReasoningEffort>,
    chatgpt_supported_efforts: Option<&[ReasoningEffort]>,
) -> Option<EffortMode> {
    match provider.protocol {
        AiProtocol::ChatgptOauth => {
            if let Some(supported) = chatgpt_supported_efforts {
                if supported.is_empty() {
                    return None;
                }
                if let Some(effort) = requested_effort {
                    return supported
                        .contains(&effort)
                        .then_some(EffortMode::OpenaiResponsesEffort);
                }
                return Some(EffortMode::OpenaiResponsesEffort);
            }
            is_openai_effort_model(model).then_some(EffortMode::OpenaiResponsesEffort)
        }
        AiProtocol::OpenaiResponses => (is_official_host(base, "api.openai.com", &["/v1"])
            && is_openai_effort_model(model))
        .then_some(EffortMode::OpenaiResponsesEffort),
        AiProtocol::OpenaiCompatible => {
            if is_official_host(base, "api.openai.com", &["/v1"]) && is_openai_effort_model(model) {
                Some(EffortMode::OpenaiCompatEffort)
            } else if is_official_host(
                base,
                "generativelanguage.googleapis.com",
                &["/v1beta/openai"],
            ) && is_gemini_effort_model(model)
            {
                Some(EffortMode::OpenaiCompatEffort)
            } else {
                None
            }
        }
        AiProtocol::Anthropic => {
            if provider.auth != AuthMode::Anthropic
                || !is_official_host(base, "api.anthropic.com", &["/", "/v1"])
            {
                return None;
            }
            classify_anthropic_model(model)
        }
        AiProtocol::Ollama => is_ollama_effort_model(model).then_some(EffortMode::OllamaEffort),
        _ => None,
    }
}

/// 根据协议与生效中的思考强度计算合适的对话 max_tokens 上限，避免思考过程耗尽 4096 配额或触发 Anthropic 400。
pub fn chat_max_tokens(
    provider: &AiProvider,
    base: Option<&url::Url>,
    model: &str,
    effort: Option<ReasoningEffort>,
    chatgpt_supported_efforts: Option<&[ReasoningEffort]>,
) -> Option<u32> {
    let default_limit = matches!(
        provider.protocol,
        AiProtocol::OpenaiResponses | AiProtocol::Anthropic | AiProtocol::Ollama
    )
    .then_some(4096);

    let Some(effort) = effort else {
        return default_limit;
    };
    let Some(base) = base else {
        return default_limit;
    };
    match classify_reasoning_effort(provider, base, model, Some(effort), chatgpt_supported_efforts)
    {
        Some(EffortMode::AnthropicBudget) => Some(anthropic_budget_tokens(effort) + 4096),
        Some(EffortMode::AnthropicAdaptive)
        | Some(EffortMode::OpenaiResponsesEffort)
        | Some(EffortMode::OllamaEffort) => Some(16_384),
        _ => default_limit,
    }
}
