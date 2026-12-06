use crate::{secrets::SecretStatus, translation_protocol::Protocol as DedicatedProtocol};
use serde::{Deserialize, Deserializer, Serialize};
use std::sync::Mutex;

#[derive(Default)]
pub struct AiRegistryState {
    pub(super) lock: Mutex<()>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AiProtocol {
    OpenaiCompatible,
    OpenaiResponses,
    Anthropic,
    Ollama,
    ChatgptOauth,
    QwenMt,
    GoogleCloud,
    Azure,
    Deepl,
    Libretranslate,
}

impl AiProtocol {
    pub fn is_dedicated_translation(self) -> bool {
        matches!(
            self,
            Self::QwenMt | Self::GoogleCloud | Self::Azure | Self::Deepl | Self::Libretranslate
        )
    }

    pub fn requires_model(self) -> bool {
        !matches!(
            self,
            Self::GoogleCloud | Self::Azure | Self::Deepl | Self::Libretranslate
        )
    }

    pub fn to_dedicated(self) -> Option<DedicatedProtocol> {
        match self {
            Self::QwenMt => Some(DedicatedProtocol::QwenMt),
            Self::GoogleCloud => Some(DedicatedProtocol::GoogleCloud),
            Self::Azure => Some(DedicatedProtocol::Azure),
            Self::Deepl => Some(DedicatedProtocol::Deepl),
            Self::Libretranslate => Some(DedicatedProtocol::Libretranslate),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AuthMode {
    Bearer,
    ApiKey,
    Anthropic,
    GoogleKey,
    AzureKey,
    DeeplKey,
    LibreKey,
    None,
}

impl AuthMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Bearer => "bearer",
            Self::ApiKey => "api-key",
            Self::Anthropic => "anthropic",
            Self::GoogleKey => "google-key",
            Self::AzureKey => "azure-key",
            Self::DeeplKey => "deepl-key",
            Self::LibreKey => "libre-key",
            Self::None => "none",
        }
    }

    pub(super) fn from_legacy(raw: &str) -> Option<Self> {
        Some(match raw {
            "bearer" => Self::Bearer,
            "api-key" => Self::ApiKey,
            "anthropic" => Self::Anthropic,
            "google-key" => Self::GoogleKey,
            "azure-key" => Self::AzureKey,
            "deepl-key" => Self::DeeplKey,
            "libre-key" => Self::LibreKey,
            "none" => Self::None,
            _ => return None,
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TokenParam {
    Auto,
    MaxTokens,
    MaxCompletionTokens,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AiModelEntry {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub enabled: bool,
    pub for_chat: bool,
    pub for_translation: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token_param: Option<TokenParam>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SystemRoleMode {
    System,
    Developer,
    MergeIntoUser,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AiProviderCompatibility {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub system_role_mode: Option<SystemRoleMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disable_thinking_on_translate: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub force_non_streaming: Option<bool>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AiProviderSpecialized {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_language: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_language: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AiProvider {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,
    pub protocol: AiProtocol,
    pub base_url: String,
    pub auth: AuthMode,
    pub enabled: bool,
    pub streaming: bool,
    #[serde(default)]
    pub models: Vec<AiModelEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compatibility: Option<AiProviderCompatibility>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub specialized: Option<AiProviderSpecialized>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AiSelection {
    pub provider_id: String,
    pub model_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AiProvidersConfig {
    pub version: u32,
    pub providers: Vec<AiProvider>,
    #[serde(default)]
    pub default_chat: Option<AiSelection>,
    #[serde(default)]
    pub default_translation: Option<AiSelection>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AiCredentialInput {
    pub key: String,
    pub session_only: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProviderSaveResult {
    pub config: AiProvidersConfig,
    pub secret_status: SecretStatus,
    pub warning: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProviderDeleteResult {
    pub config: AiProvidersConfig,
    pub warning: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProviderTestResult {
    pub model: String,
    pub elapsed_ms: u128,
    pub streaming: bool,
    pub mode: String,
}

fn deserialize_some<'de, T, D>(deserializer: D) -> Result<Option<T>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AiDefaultsPatch {
    #[serde(default, deserialize_with = "deserialize_some")]
    pub default_chat: Option<Option<AiSelection>>,
    #[serde(default, deserialize_with = "deserialize_some")]
    pub default_translation: Option<Option<AiSelection>>,
}

