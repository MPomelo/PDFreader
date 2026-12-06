use crate::{local, translation, translation_protocol::Protocol as DedicatedProtocol};
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

use super::{
    read_config_file,
    types::{
        AiModelEntry, AiProtocol, AiProvider, AiProviderCompatibility, AiProviderSpecialized,
        AiProvidersConfig, AiSelection, AuthMode,
    },
    validate::{
        builtin_chatgpt_provider, default_config, is_placeholder_host, normalize_provider_base_url,
        provider_binding, validate_config, validate_provider,
    },
    write_config_file, CredentialBackend, CHATGPT_OAUTH_PROVIDER_ID, CONFIG_FILENAME,
    MAX_MODELS_PER_PROVIDER, MIGRATED_MARKER,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct LegacyChatApiProfile {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) base_url: String,
    pub(super) model: String,
    pub(super) auth: String,
    pub(super) streaming: bool,
}

impl LegacyChatApiProfile {
    pub(super) fn v1_binding(&self, normalized_base: &str) -> String {
        let mut digest = Sha256::new();
        digest.update(self.id.as_bytes());
        digest.update([0]);
        digest.update(normalized_base.as_bytes());
        digest.update([0]);
        digest.update(self.auth.as_bytes());
        format!("chat-api|{:x}", digest.finalize())
    }
}

fn read_legacy_json<T: DeserializeOwned>(config_dir: &Path, filename: &str, label: &str) -> Result<Option<T>, String> {
    let path = config_dir.join(filename);
    if !path.exists() {
        return Ok(None);
    }
    let bytes = fs::read(&path).map_err(|_| format!("无法读取{label}，原文件已保留。"))?;
    if bytes.len() > 256 * 1024 {
        return Err(format!("{label}文件过大，原文件已保留。"));
    }
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|_| format!("{label}文件损坏，原文件已保留。"))
}

fn read_legacy_chat_preferences(local_dir: &Path) -> Result<Option<Value>, String> {
    let v2_prefs = local_dir.join("chat-v2").join("preferences.json");
    if v2_prefs.exists() {
        let record = local::read(&v2_prefs)?;
        return Ok((!record.data.is_null()).then_some(record.data));
    }
    let legacy_chat = local_dir.join("chat.json");
    if legacy_chat.exists() {
        let record = local::read(&legacy_chat)?;
        return Ok(record.data.get("preferences").filter(|v| v.is_object()).cloned());
    }
    Ok(None)
}

fn ensure_unique_id(base: &str, existing: &[AiProvider]) -> String {
    let sanitized: String = base
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .take(70)
        .collect();
    let candidate = if sanitized.is_empty() { "provider".to_string() } else { sanitized };
    if !existing.iter().any(|p| p.id == candidate) {
        return candidate;
    }
    (2..=999)
        .map(|n| format!("{candidate}-{n}"))
        .find(|next| !existing.iter().any(|p| p.id == *next))
        .unwrap_or_else(|| format!("{candidate}-extra"))
}

fn upsert_model(models: &mut Vec<AiModelEntry>, model_id: &str, for_chat: bool, for_translation: bool) {
    let trimmed = model_id.trim();
    if trimmed.is_empty() || trimmed.len() > 256 {
        return;
    }
    if let Some(existing) = models.iter_mut().find(|m| m.id == trimmed) {
        existing.enabled = true;
        existing.for_chat |= for_chat;
        existing.for_translation |= for_translation;
        return;
    }
    if models.len() < MAX_MODELS_PER_PROVIDER {
        models.push(AiModelEntry {
            id: trimmed.to_owned(),
            label: None,
            enabled: true,
            for_chat,
            for_translation,
            reasoning: None,
            token_param: None,
        });
    }
}

fn record_cred(migrations: &mut Vec<(String, String)>, provider: &AiProvider, old_binding: Option<&str>) {
    if provider.auth != AuthMode::None {
        if let (Some(old_b), Ok(new_b)) = (old_binding, provider_binding(provider)) {
            migrations.push((old_b.to_owned(), new_b));
        }
    }
}

fn migrate_secret_pair(backend: &dyn CredentialBackend, old_v1_binding: &str, new_v2_binding: &str) {
    if backend.try_read(new_v2_binding).ok().flatten().is_some() {
        return;
    }
    if let Ok(Some(secret)) = backend.try_read(old_v1_binding) {
        if backend.save(new_v2_binding, secret, false).is_err() {
            if let Ok(Some(retry_secret)) = backend.try_read(old_v1_binding) {
                let _ = backend.save(new_v2_binding, retry_secret, true);
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn merge_or_insert_provider(
    providers: &mut Vec<AiProvider>,
    migrations: &mut Vec<(String, String)>,
    matcher: impl Fn(&AiProvider) -> bool,
    base_id: &str,
    name: &str,
    preset_id: Option<&str>,
    protocol: AiProtocol,
    base_url: String,
    auth: AuthMode,
    streaming: bool,
    model: &str,
    default_model: &str,
    old_binding: Option<&str>,
) -> Option<String> {
    if let Some(existing) = providers.iter_mut().find(|p| matcher(p)) {
        upsert_model(&mut existing.models, model, true, true);
        existing.streaming |= streaming;
        record_cred(migrations, existing, old_binding);
        return Some(existing.id.clone());
    }
    let mut models = Vec::new();
    upsert_model(&mut models, if model.is_empty() { default_model } else { model }, true, true);
    let mut provider = AiProvider {
        id: ensure_unique_id(base_id, providers),
        name: name.to_owned(),
        preset_id: preset_id.map(str::to_owned),
        protocol,
        base_url,
        auth,
        enabled: true,
        streaming,
        models,
        compatibility: None,
        specialized: None,
    };
    if validate_provider(&mut provider).is_ok() {
        record_cred(migrations, &provider, old_binding);
        let pid = provider.id.clone();
        providers.push(provider);
        return Some(pid);
    }
    None
}

pub(super) fn load_or_migrate_with_paths(
    config_dir: &Path,
    local_dir: &Path,
    backend: &dyn CredentialBackend,
) -> Result<AiProvidersConfig, String> {
    let config_path = config_dir.join(CONFIG_FILENAME);
    if let Some(existing) = read_config_file(&config_path)? {
        return Ok(existing);
    }

    let legacy_translation: Option<translation::Config> =
        read_legacy_json(config_dir, "api-settings-v1.json", "旧版翻译配置")?;
    let legacy_chat_api: Option<Vec<LegacyChatApiProfile>> =
        read_legacy_json(config_dir, "chat-api-profiles-v1.json", "旧版对话 API 配置")?;
    let legacy_prefs = read_legacy_chat_preferences(local_dir)?;
    let has_any_legacy = legacy_translation.is_some() || legacy_chat_api.is_some() || legacy_prefs.is_some();

    let mut config = if !has_any_legacy {
        default_config()
    } else {
        let mut providers = vec![builtin_chatgpt_provider()];
        let mut default_translation = None;
        let mut default_chat = None;
        let mut migrations = Vec::new();
        let mut chat_api_id_map = HashMap::new();

        // 1. 迁移旧翻译服务配置（api-settings-v1.json）
        if let Some(trans_cfg) = legacy_translation {
            for p in &trans_cfg.profiles {
                let old_binding = translation::binding(p).ok();
                let protocol = match (&p.specialized, p.preset_id.as_deref()) {
                    (Some(spec), _) => match spec.protocol {
                        DedicatedProtocol::QwenMt => AiProtocol::QwenMt,
                        DedicatedProtocol::GoogleCloud => AiProtocol::GoogleCloud,
                        DedicatedProtocol::Azure => AiProtocol::Azure,
                        DedicatedProtocol::Deepl => AiProtocol::Deepl,
                        DedicatedProtocol::Libretranslate => AiProtocol::Libretranslate,
                        DedicatedProtocol::Anthropic => AiProtocol::Anthropic,
                    },
                    (None, Some("ollama-local")) => AiProtocol::Ollama,
                    (None, _) => AiProtocol::OpenaiCompatible,
                };
                let (Some(auth), Ok(norm_url)) = (AuthMode::from_legacy(&p.auth), normalize_provider_base_url(protocol, &p.base_url)) else {
                    continue;
                };
                let has_legacy_key = old_binding.as_deref().and_then(|b| backend.try_read(b).ok().flatten()).is_some();
                if is_placeholder_host(&norm_url) && p.model.trim().is_empty() && p.id != trans_cfg.active_id && !has_legacy_key {
                    continue;
                }
                let mut models = Vec::new();
                upsert_model(&mut models, &p.model, !protocol.is_dedicated_translation(), true);
                let non_empty = |s: &str| (!s.trim().is_empty()).then(|| s.trim().to_owned());
                let specialized = p.specialized.as_ref().and_then(|spec| {
                    let s = AiProviderSpecialized {
                        source_language: non_empty(&spec.source_language),
                        target_language: non_empty(&spec.target_language),
                        region: non_empty(&spec.region),
                    };
                    (s.source_language.is_some() || s.target_language.is_some() || s.region.is_some()).then_some(s)
                });
                let compatibility = (p.provider == "mimo" || p.preset_id.as_deref() == Some("mimo")).then_some(
                    AiProviderCompatibility { system_role_mode: None, disable_thinking_on_translate: Some(true), force_non_streaming: None },
                );
                let mut provider = AiProvider {
                    id: ensure_unique_id(&p.id, &providers),
                    name: p.name.trim().to_owned(),
                    preset_id: p.preset_id.clone().or_else(|| matches!(p.provider.as_str(), "deepseek" | "mimo").then(|| p.provider.clone())),
                    protocol,
                    base_url: norm_url.as_str().trim_end_matches('/').to_owned(),
                    auth,
                    enabled: true,
                    streaming: trans_cfg.streaming,
                    models,
                    compatibility,
                    specialized,
                };
                if validate_provider(&mut provider).is_ok() {
                    record_cred(&mut migrations, &provider, old_binding.as_deref());
                    if p.id == trans_cfg.active_id {
                        default_translation = Some(AiSelection { provider_id: provider.id.clone(), model_id: p.model.trim().to_owned() });
                    }
                    providers.push(provider);
                }
            }
        }

        // 2. 迁移旧对话第三方 API 配置（chat-api-profiles-v1.json），按 (normalized_base_url, auth) 去重合并
        if let Some(chat_profiles) = legacy_chat_api {
            for cp in &chat_profiles {
                let (Some(auth), Ok(norm_url)) = (AuthMode::from_legacy(&cp.auth), normalize_provider_base_url(AiProtocol::OpenaiCompatible, &cp.base_url)) else {
                    continue;
                };
                let norm_str = norm_url.as_str().trim_end_matches('/');
                let old_binding = cp.v1_binding(norm_str);
                if let Some(pid) = merge_or_insert_provider(
                    &mut providers,
                    &mut migrations,
                    |e| e.protocol == AiProtocol::OpenaiCompatible && e.base_url.eq_ignore_ascii_case(norm_str) && e.auth == auth,
                    &cp.id,
                    cp.name.trim(),
                    None,
                    AiProtocol::OpenaiCompatible,
                    norm_str.to_owned(),
                    auth,
                    cp.streaming,
                    &cp.model,
                    "",
                    Some(&old_binding),
                ) {
                    chat_api_id_map.insert(cp.id.clone(), pid);
                }
            }
        }

        // 3. 迁移旧对话偏好（preferences.json）中的默认路由与官方直连凭据
        if let Some(prefs) = legacy_prefs {
            let pref_provider = prefs["provider"].as_str().unwrap_or("");
            let models_obj = &prefs["models"];
            let ollama_port = prefs["ollamaPort"].as_u64().filter(|&p| (1..=65535).contains(&p)).unwrap_or(11434) as u16;
            let api_profile_id = prefs["apiProfileId"].as_str().unwrap_or("");
            let has_key = |b: &str| backend.try_read(b).ok().flatten().is_some();

            let openai_model = models_obj["openai"].as_str().unwrap_or("").trim();
            let openai_binding = "chat|https://api.openai.com/v1/responses";
            let openai_pid = (has_key(openai_binding) || pref_provider == "openai").then(|| {
                merge_or_insert_provider(
                    &mut providers, &mut migrations,
                    |p| matches!(p.protocol, AiProtocol::OpenaiResponses | AiProtocol::OpenaiCompatible) && p.base_url.eq_ignore_ascii_case("https://api.openai.com/v1") && p.auth == AuthMode::Bearer,
                    "openai-official", "OpenAI API", Some("openai"), AiProtocol::OpenaiResponses,
                    "https://api.openai.com/v1".into(), AuthMode::Bearer, true, openai_model, "gpt-5-mini", Some(openai_binding),
                )
            }).flatten();

            let anthropic_model = models_obj["anthropic"].as_str().unwrap_or("").trim();
            let anthropic_binding = "chat|https://api.anthropic.com/v1/messages";
            let anthropic_pid = (has_key(anthropic_binding) || pref_provider == "anthropic").then(|| {
                merge_or_insert_provider(
                    &mut providers, &mut migrations,
                    |p| p.protocol == AiProtocol::Anthropic && p.base_url.eq_ignore_ascii_case("https://api.anthropic.com") && p.auth == AuthMode::Anthropic,
                    "anthropic", "Anthropic Claude", Some("anthropic"), AiProtocol::Anthropic,
                    "https://api.anthropic.com".into(), AuthMode::Anthropic, true, anthropic_model, "claude-sonnet-4-6", Some(anthropic_binding),
                )
            }).flatten();

            let ollama_model = models_obj["ollama"].as_str().unwrap_or("").trim();
            let ollama_base = format!("http://127.0.0.1:{ollama_port}");
            let ollama_pid = (!ollama_model.is_empty() || pref_provider == "ollama").then(|| {
                merge_or_insert_provider(
                    &mut providers, &mut migrations,
                    |p| p.protocol == AiProtocol::Ollama && p.base_url.eq_ignore_ascii_case(&ollama_base),
                    "ollama-local", "Ollama 本地", Some("ollama-local"), AiProtocol::Ollama,
                    ollama_base.clone(), AuthMode::None, true, ollama_model, "", None,
                )
            }).flatten();

            let non_empty_or = |v: &str, fallback: &str| if v.is_empty() { fallback.to_owned() } else { v.to_owned() };
            default_chat = match pref_provider {
                "chatgpt" => Some(AiSelection { provider_id: CHATGPT_OAUTH_PROVIDER_ID.into(), model_id: models_obj["chatgpt"].as_str().unwrap_or("").trim().to_owned() }),
                "compatible" => chat_api_id_map.get(api_profile_id).map(|pid| {
                    let pref_m = models_obj["compatible"].as_str().unwrap_or("").trim();
                    let fb = providers.iter().find(|p| &p.id == pid).and_then(|p| p.models.first()).map(|m| m.id.as_str()).unwrap_or("");
                    AiSelection { provider_id: pid.clone(), model_id: non_empty_or(pref_m, fb) }
                }),
                "openai" => openai_pid.map(|pid| AiSelection { provider_id: pid, model_id: non_empty_or(openai_model, "gpt-5-mini") }),
                "anthropic" => anthropic_pid.map(|pid| AiSelection { provider_id: pid, model_id: non_empty_or(anthropic_model, "claude-sonnet-4-6") }),
                "ollama" => ollama_pid.map(|pid| AiSelection { provider_id: pid, model_id: ollama_model.to_owned() }),
                _ => None,
            };
        }

        for (old_b, new_b) in &migrations {
            migrate_secret_pair(backend, old_b, new_b);
        }

        AiProvidersConfig {
            version: 1,
            providers,
            default_chat: default_chat.or_else(|| Some(AiSelection { provider_id: CHATGPT_OAUTH_PROVIDER_ID.into(), model_id: String::new() })),
            default_translation,
        }
    };

    validate_config(&mut config)?;
    write_config_file(&config_path, &config)?;

    if has_any_legacy {
        let marker_path = config_dir.join(MIGRATED_MARKER);
        if !marker_path.exists() {
            let ts = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
            let data = serde_json::to_vec_pretty(&json!({ "version": 1, "migratedAt": ts, "providerCount": config.providers.len() }))
                .unwrap_or_else(|_| b"{}".to_vec());
            let _ = crate::files::atomic_write_checked(&marker_path, &data, || Ok(()));
        }
    }

    Ok(config)
}
