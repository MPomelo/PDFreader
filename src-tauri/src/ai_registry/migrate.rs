use crate::{
    local,
    translation,
    translation_protocol::Protocol as DedicatedProtocol,
};
use serde::Deserialize;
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

fn read_legacy_translation(config_dir: &Path) -> Result<Option<translation::Config>, String> {
    let path = config_dir.join("api-settings-v1.json");
    if !path.exists() {
        return Ok(None);
    }
    let bytes = fs::read(&path).map_err(|_| "无法读取旧版翻译配置，原文件已保留。")?;
    if bytes.len() > 256 * 1024 {
        return Err("旧版翻译配置文件过大，原文件已保留。".into());
    }
    let config: translation::Config =
        serde_json::from_slice(&bytes).map_err(|_| "旧版翻译配置文件损坏，原文件已保留。")?;
    Ok(Some(config))
}

fn read_legacy_chat_api(config_dir: &Path) -> Result<Option<Vec<LegacyChatApiProfile>>, String> {
    let path = config_dir.join("chat-api-profiles-v1.json");
    if !path.exists() {
        return Ok(None);
    }
    let bytes = fs::read(&path).map_err(|_| "无法读取旧版对话 API 配置，原文件已保留。")?;
    if bytes.len() > 256 * 1024 {
        return Err("旧版对话 API 配置文件过大，原文件已保留。".into());
    }
    let profiles: Vec<LegacyChatApiProfile> =
        serde_json::from_slice(&bytes).map_err(|_| "旧版对话 API 配置文件损坏，原文件已保留。")?;
    Ok(Some(profiles))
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
        let prefs = record.data.get("preferences").cloned();
        return Ok(prefs.filter(|v| v.is_object()));
    }
    Ok(None)
}

fn ensure_unique_id(base: &str, existing: &[AiProvider]) -> String {
    let sanitized: String = base
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .take(70)
        .collect();
    let candidate = if sanitized.is_empty() {
        "provider".to_string()
    } else {
        sanitized
    };
    if !existing.iter().any(|p| p.id == candidate) {
        return candidate;
    }
    for n in 2..=999 {
        let next = format!("{candidate}-{n}");
        if !existing.iter().any(|p| p.id == next) {
            return next;
        }
    }
    format!("{candidate}-extra")
}

fn upsert_model(
    models: &mut Vec<AiModelEntry>,
    model_id: &str,
    for_chat: bool,
    for_translation: bool,
) {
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

fn migrate_secret_pair(
    backend: &dyn CredentialBackend,
    old_v1_binding: &str,
    new_v2_binding: &str,
) {
    if backend.try_read(new_v2_binding).ok().flatten().is_some() {
        return;
    }
    if let Ok(Some(secret)) = backend.try_read(old_v1_binding) {
        if backend.save(new_v2_binding, secret, false).is_err() {
            // 若系统凭据管理器暂不可用，降级写入会话密钥，避免阻塞启动迁移。
            if let Ok(Some(retry_secret)) = backend.try_read(old_v1_binding) {
                let _ = backend.save(new_v2_binding, retry_secret, true);
            }
        }
    }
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

    let legacy_translation = read_legacy_translation(config_dir)?;
    let legacy_chat_api = read_legacy_chat_api(config_dir)?;
    let legacy_prefs = read_legacy_chat_preferences(local_dir)?;

    let has_any_legacy =
        legacy_translation.is_some() || legacy_chat_api.is_some() || legacy_prefs.is_some();

    let mut config = if !has_any_legacy {
        default_config()
    } else {
        let mut providers: Vec<AiProvider> = vec![builtin_chatgpt_provider()];
        let mut default_translation: Option<AiSelection> = None;
        let mut default_chat: Option<AiSelection> = None;
        let mut credential_migrations: Vec<(String, String)> = Vec::new();
        let mut chat_api_id_map: HashMap<String, String> = HashMap::new();

        // 1. 迁移旧翻译服务配置（api-settings-v1.json）
        if let Some(trans_cfg) = legacy_translation {
            let streaming = trans_cfg.streaming;
            for p in &trans_cfg.profiles {
                let old_binding = translation::binding(p).ok();
                let protocol = if let Some(spec) = &p.specialized {
                    match spec.protocol {
                        DedicatedProtocol::QwenMt => AiProtocol::QwenMt,
                        DedicatedProtocol::GoogleCloud => AiProtocol::GoogleCloud,
                        DedicatedProtocol::Azure => AiProtocol::Azure,
                        DedicatedProtocol::Deepl => AiProtocol::Deepl,
                        DedicatedProtocol::Libretranslate => AiProtocol::Libretranslate,
                        DedicatedProtocol::Anthropic => AiProtocol::Anthropic,
                    }
                } else if p.preset_id.as_deref() == Some("ollama-local") {
                    AiProtocol::Ollama
                } else {
                    AiProtocol::OpenaiCompatible
                };

                let Some(auth) = AuthMode::from_legacy(&p.auth) else {
                    continue;
                };
                let Ok(norm_url) = normalize_provider_base_url(protocol, &p.base_url) else {
                    continue;
                };

                // 跳过未配置过密钥且无模型、非激活项的默认 example.com 占位模板
                let has_legacy_key = old_binding
                    .as_deref()
                    .and_then(|b| backend.try_read(b).ok().flatten())
                    .is_some();
                if is_placeholder_host(&norm_url)
                    && p.model.trim().is_empty()
                    && p.id != trans_cfg.active_id
                    && !has_legacy_key
                {
                    continue;
                }

                let id = ensure_unique_id(&p.id, &providers);
                let mut models = Vec::new();
                upsert_model(
                    &mut models,
                    &p.model,
                    !protocol.is_dedicated_translation(),
                    true,
                );
                let specialized = p.specialized.as_ref().and_then(|spec| {
                    let s = AiProviderSpecialized {
                        source_language: (!spec.source_language.trim().is_empty())
                            .then(|| spec.source_language.trim().to_owned()),
                        target_language: (!spec.target_language.trim().is_empty())
                            .then(|| spec.target_language.trim().to_owned()),
                        region: (!spec.region.trim().is_empty())
                            .then(|| spec.region.trim().to_owned()),
                    };
                    (s.source_language.is_some()
                        || s.target_language.is_some()
                        || s.region.is_some())
                    .then_some(s)
                });
                let compatibility = if p.provider == "mimo" || p.preset_id.as_deref() == Some("mimo")
                {
                    Some(AiProviderCompatibility {
                        system_role_mode: None,
                        disable_thinking_on_translate: Some(true),
                        force_non_streaming: None,
                    })
                } else {
                    None
                };

                let mut provider = AiProvider {
                    id: id.clone(),
                    name: p.name.trim().to_owned(),
                    preset_id: p.preset_id.clone().or_else(|| {
                        matches!(p.provider.as_str(), "deepseek" | "mimo")
                            .then(|| p.provider.clone())
                    }),
                    protocol,
                    base_url: norm_url.as_str().trim_end_matches('/').to_owned(),
                    auth,
                    enabled: true,
                    streaming,
                    models,
                    compatibility,
                    specialized,
                };
                if validate_provider(&mut provider).is_ok() {
                    if let (Some(old_b), Ok(new_b)) = (old_binding, provider_binding(&provider)) {
                        if auth != AuthMode::None {
                            credential_migrations.push((old_b, new_b));
                        }
                    }
                    if p.id == trans_cfg.active_id {
                        default_translation = Some(AiSelection {
                            provider_id: provider.id.clone(),
                            model_id: p.model.trim().to_owned(),
                        });
                    }
                    providers.push(provider);
                }
            }
        }

        // 2. 迁移旧对话第三方 API 配置（chat-api-profiles-v1.json），按 (normalized_base_url, auth) 智能去重合并
        if let Some(chat_profiles) = legacy_chat_api {
            for cp in &chat_profiles {
                let Some(auth) = AuthMode::from_legacy(&cp.auth) else {
                    continue;
                };
                let Ok(norm_url) =
                    normalize_provider_base_url(AiProtocol::OpenaiCompatible, &cp.base_url)
                else {
                    continue;
                };
                let norm_str = norm_url.as_str().trim_end_matches('/');
                let old_binding = cp.v1_binding(norm_str);

                if let Some(existing) = providers.iter_mut().find(|existing| {
                    existing.protocol == AiProtocol::OpenaiCompatible
                        && existing.base_url.eq_ignore_ascii_case(norm_str)
                        && existing.auth == auth
                }) {
                    upsert_model(&mut existing.models, &cp.model, true, true);
                    existing.streaming |= cp.streaming;
                    if let Ok(new_b) = provider_binding(existing) {
                        if auth != AuthMode::None {
                            credential_migrations.push((old_binding, new_b));
                        }
                    }
                    chat_api_id_map.insert(cp.id.clone(), existing.id.clone());
                } else {
                    let id = ensure_unique_id(&cp.id, &providers);
                    let mut models = Vec::new();
                    upsert_model(&mut models, &cp.model, true, true);
                    let mut provider = AiProvider {
                        id: id.clone(),
                        name: cp.name.trim().to_owned(),
                        preset_id: None,
                        protocol: AiProtocol::OpenaiCompatible,
                        base_url: norm_str.to_owned(),
                        auth,
                        enabled: true,
                        streaming: cp.streaming,
                        models,
                        compatibility: None,
                        specialized: None,
                    };
                    if validate_provider(&mut provider).is_ok() {
                        if let Ok(new_b) = provider_binding(&provider) {
                            if auth != AuthMode::None {
                                credential_migrations.push((old_binding, new_b));
                            }
                        }
                        chat_api_id_map.insert(cp.id.clone(), provider.id.clone());
                        providers.push(provider);
                    }
                }
            }
        }

        // 3. 迁移旧对话偏好（preferences.json）中的默认路由与官方直连凭据
        if let Some(prefs) = legacy_prefs {
            let pref_provider = prefs["provider"].as_str().unwrap_or("");
            let models_obj = &prefs["models"];
            let ollama_port = prefs["ollamaPort"]
                .as_u64()
                .filter(|&p| (1..=65535).contains(&p))
                .unwrap_or(11434) as u16;
            let api_profile_id = prefs["apiProfileId"].as_str().unwrap_or("");

            // 3a. OpenAI 官方 Responses 直连（若旧对话配置过密钥或选为默认）
            let openai_v1_binding = "chat|https://api.openai.com/v1/responses";
            let has_openai_chat_key = backend
                .try_read(openai_v1_binding)
                .ok()
                .flatten()
                .is_some();
            let openai_model = models_obj["openai"].as_str().unwrap_or("").trim();
            let mut openai_provider_id = None;
            if has_openai_chat_key || pref_provider == "openai" {
                let target_base = "https://api.openai.com/v1";
                if let Some(existing) = providers.iter_mut().find(|p| {
                    matches!(
                        p.protocol,
                        AiProtocol::OpenaiResponses | AiProtocol::OpenaiCompatible
                    ) && p.base_url.eq_ignore_ascii_case(target_base)
                        && p.auth == AuthMode::Bearer
                }) {
                    upsert_model(&mut existing.models, openai_model, true, true);
                    if let Ok(new_b) = provider_binding(existing) {
                        credential_migrations.push((openai_v1_binding.to_owned(), new_b));
                    }
                    openai_provider_id = Some(existing.id.clone());
                } else {
                    let id = ensure_unique_id("openai-official", &providers);
                    let mut models = Vec::new();
                    upsert_model(
                        &mut models,
                        if openai_model.is_empty() {
                            "gpt-5-mini"
                        } else {
                            openai_model
                        },
                        true,
                        true,
                    );
                    let mut provider = AiProvider {
                        id: id.clone(),
                        name: "OpenAI API".into(),
                        preset_id: Some("openai".into()),
                        protocol: AiProtocol::OpenaiResponses,
                        base_url: target_base.into(),
                        auth: AuthMode::Bearer,
                        enabled: true,
                        streaming: true,
                        models,
                        compatibility: None,
                        specialized: None,
                    };
                    if validate_provider(&mut provider).is_ok() {
                        if let Ok(new_b) = provider_binding(&provider) {
                            credential_migrations.push((openai_v1_binding.to_owned(), new_b));
                        }
                        openai_provider_id = Some(provider.id.clone());
                        providers.push(provider);
                    }
                }
            }

            // 3b. Anthropic 官方直连（若旧对话配置过密钥或选为默认）
            let anthropic_v1_binding = "chat|https://api.anthropic.com/v1/messages";
            let has_anthropic_chat_key = backend
                .try_read(anthropic_v1_binding)
                .ok()
                .flatten()
                .is_some();
            let anthropic_model = models_obj["anthropic"].as_str().unwrap_or("").trim();
            let mut anthropic_provider_id = None;
            if has_anthropic_chat_key || pref_provider == "anthropic" {
                let target_base = "https://api.anthropic.com";
                if let Some(existing) = providers.iter_mut().find(|p| {
                    p.protocol == AiProtocol::Anthropic
                        && p.base_url.eq_ignore_ascii_case(target_base)
                        && p.auth == AuthMode::Anthropic
                }) {
                    upsert_model(&mut existing.models, anthropic_model, true, true);
                    if let Ok(new_b) = provider_binding(existing) {
                        credential_migrations.push((anthropic_v1_binding.to_owned(), new_b));
                    }
                    anthropic_provider_id = Some(existing.id.clone());
                } else {
                    let id = ensure_unique_id("anthropic", &providers);
                    let mut models = Vec::new();
                    upsert_model(
                        &mut models,
                        if anthropic_model.is_empty() {
                            "claude-sonnet-4-6"
                        } else {
                            anthropic_model
                        },
                        true,
                        true,
                    );
                    let mut provider = AiProvider {
                        id: id.clone(),
                        name: "Anthropic Claude".into(),
                        preset_id: Some("anthropic".into()),
                        protocol: AiProtocol::Anthropic,
                        base_url: target_base.into(),
                        auth: AuthMode::Anthropic,
                        enabled: true,
                        streaming: true,
                        models,
                        compatibility: None,
                        specialized: None,
                    };
                    if validate_provider(&mut provider).is_ok() {
                        if let Ok(new_b) = provider_binding(&provider) {
                            credential_migrations.push((anthropic_v1_binding.to_owned(), new_b));
                        }
                        anthropic_provider_id = Some(provider.id.clone());
                        providers.push(provider);
                    }
                }
            }

            // 3c. Ollama 本地（若旧对话配置过 Ollama 模型或选为默认）
            let ollama_model = models_obj["ollama"].as_str().unwrap_or("").trim();
            let mut ollama_provider_id = None;
            if !ollama_model.is_empty() || pref_provider == "ollama" {
                let target_base = format!("http://127.0.0.1:{ollama_port}");
                if let Some(existing) = providers.iter_mut().find(|p| {
                    p.protocol == AiProtocol::Ollama && p.base_url.eq_ignore_ascii_case(&target_base)
                }) {
                    upsert_model(&mut existing.models, ollama_model, true, true);
                    ollama_provider_id = Some(existing.id.clone());
                } else {
                    let id = ensure_unique_id("ollama-local", &providers);
                    let mut models = Vec::new();
                    upsert_model(&mut models, ollama_model, true, true);
                    let mut provider = AiProvider {
                        id: id.clone(),
                        name: "Ollama 本地".into(),
                        preset_id: Some("ollama-local".into()),
                        protocol: AiProtocol::Ollama,
                        base_url: target_base,
                        auth: AuthMode::None,
                        enabled: true,
                        streaming: true,
                        models,
                        compatibility: None,
                        specialized: None,
                    };
                    if validate_provider(&mut provider).is_ok() {
                        ollama_provider_id = Some(provider.id.clone());
                        providers.push(provider);
                    }
                }
            }

            // 3d. 还原默认对话路由
            default_chat = match pref_provider {
                "chatgpt" => Some(AiSelection {
                    provider_id: CHATGPT_OAUTH_PROVIDER_ID.into(),
                    model_id: models_obj["chatgpt"].as_str().unwrap_or("").trim().to_owned(),
                }),
                "compatible" => chat_api_id_map.get(api_profile_id).map(|pid| {
                    let model_from_pref =
                        models_obj["compatible"].as_str().unwrap_or("").trim();
                    let fallback_model = providers
                        .iter()
                        .find(|p| &p.id == pid)
                        .and_then(|p| p.models.first())
                        .map(|m| m.id.as_str())
                        .unwrap_or("");
                    AiSelection {
                        provider_id: pid.clone(),
                        model_id: if !model_from_pref.is_empty() {
                            model_from_pref.to_owned()
                        } else {
                            fallback_model.to_owned()
                        },
                    }
                }),
                "openai" => openai_provider_id.map(|pid| AiSelection {
                    provider_id: pid,
                    model_id: if openai_model.is_empty() {
                        "gpt-5-mini".into()
                    } else {
                        openai_model.to_owned()
                    },
                }),
                "anthropic" => anthropic_provider_id.map(|pid| AiSelection {
                    provider_id: pid,
                    model_id: if anthropic_model.is_empty() {
                        "claude-sonnet-4-6".into()
                    } else {
                        anthropic_model.to_owned()
                    },
                }),
                "ollama" => ollama_provider_id.map(|pid| AiSelection {
                    provider_id: pid,
                    model_id: ollama_model.to_owned(),
                }),
                _ => None,
            };
        }

        // 执行凭据无损迁移（只读旧 v1 凭据写入新 v2 凭据，绝不删除旧凭据）
        for (old_b, new_b) in &credential_migrations {
            migrate_secret_pair(backend, old_b, new_b);
        }

        if default_chat.is_none() {
            default_chat = Some(AiSelection {
                provider_id: CHATGPT_OAUTH_PROVIDER_ID.into(),
                model_id: String::new(),
            });
        }

        AiProvidersConfig {
            version: 1,
            providers,
            default_chat,
            default_translation,
        }
    };

    validate_config(&mut config)?;
    write_config_file(&config_path, &config)?;

    if has_any_legacy {
        let marker_path = config_dir.join(MIGRATED_MARKER);
        if !marker_path.exists() {
            let ts = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs();
            let marker_data = serde_json::to_vec_pretty(&json!({
                "version": 1,
                "migratedAt": ts,
                "providerCount": config.providers.len(),
            }))
            .unwrap_or_else(|_| b"{}".to_vec());
            let _ = crate::files::atomic_write_checked(&marker_path, &marker_data, || Ok(()));
        }
    }

    Ok(config)
}

