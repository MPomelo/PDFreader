// 统一 AI 服务与模型注册表（ai-providers-v1.json）及旧配置/凭据一次性无损迁移器。
// 安全红线：
// 1. 配置文件绝不存储 API 密钥（deny_unknown_fields 拒绝携带密钥字段）；
// 2. 凭据采用 v2 绑定键 `PDFreader/v2/provider|{id}|{normalized_base_url}|{auth}|{region}`；
// 3. 旧配置与旧凭据迁移时仅只读读取，绝不删除或覆盖原文件与原凭据，保障回退安全；
// 4. 损坏的配置文件绝不静默覆盖，原样保留并返回明确提示。

mod migrate;
mod probe;
mod types;
mod validate;

pub use types::{
    AiCredentialInput, AiDefaultsPatch, AiProtocol, AiProvider,
    AiProviderDeleteResult, AiProviderSaveResult,
    AiProviderTestResult, AiProvidersConfig, AiRegistryState, AuthMode,
    SystemRoleMode, TokenParam,
};
#[cfg(test)]
pub use types::{AiModelEntry, AiProviderCompatibility, AiSelection};
pub use validate::{
    dedicated_settings, normalize_provider_base_url,
    provider_binding, validate_config, validate_provider,
};

use crate::{
    local,
    secrets::{Secret, SecretStatus, SecretStore},
    translation::ApiState,
};
use std::{
    fs,
    io::{ErrorKind, Read},
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};

use migrate::load_or_migrate_with_paths;
use probe::{fetch_provider_models_blocking, test_provider_blocking};
use validate::reject_placeholder_base;

pub(super) const CONFIG_FILENAME: &str = "ai-providers-v1.json";
pub(super) const MIGRATED_MARKER: &str = "ai-providers-v1.migrated";
pub(super) const MAX_PROVIDERS: usize = 40;
pub(super) const MAX_MODELS_PER_PROVIDER: usize = 500;
const MAX_CONFIG_SIZE: u64 = 512 * 1024;
pub const CHATGPT_OAUTH_PROVIDER_ID: &str = "chatgpt-oauth";

/// 抽象凭据读写后端，生产环境绑定 Windows 凭据管理器（`SecretStore`），单元测试可使用内存 Mock。
pub(super) trait CredentialBackend {
    fn try_read(&self, binding: &str) -> Result<Option<Secret>, String>;
    fn save(&self, binding: &str, secret: Secret, session_only: bool) -> Result<SecretStatus, String>;
    fn save_with_config(
        &self,
        binding: &str,
        secret: Secret,
        session_only: bool,
        commit: Box<dyn FnOnce() -> Result<(), String> + '_>,
    ) -> Result<(), String>;
    fn status(&self, binding: &str) -> SecretStatus;
    fn delete(&self, binding: &str) -> Result<SecretStatus, String>;
}

impl CredentialBackend for SecretStore {
    fn try_read(&self, binding: &str) -> Result<Option<Secret>, String> {
        SecretStore::try_read(self, binding)
    }

    fn save(&self, binding: &str, secret: Secret, session_only: bool) -> Result<SecretStatus, String> {
        SecretStore::save(self, binding, secret, session_only)
    }

    fn save_with_config(
        &self,
        binding: &str,
        secret: Secret,
        session_only: bool,
        commit: Box<dyn FnOnce() -> Result<(), String> + '_>,
    ) -> Result<(), String> {
        SecretStore::save_with_config(self, binding, secret, session_only, commit)
    }

    fn status(&self, binding: &str) -> SecretStatus {
        SecretStore::status(self, binding)
    }

    fn delete(&self, binding: &str) -> Result<SecretStatus, String> {
        SecretStore::delete(self, binding)
    }
}


pub(super) fn read_config_file(path: &Path) -> Result<Option<AiProvidersConfig>, String> {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("无法读取 AI 服务配置文件。".into()),
    };
    let mut data = Vec::new();
    file.take(MAX_CONFIG_SIZE + 1)
        .read_to_end(&mut data)
        .map_err(|_| "无法读取 AI 服务配置文件。")?;
    if data.len() as u64 > MAX_CONFIG_SIZE {
        return Err("AI 服务配置文件过大，未覆盖原文件。".into());
    }
    let mut config: AiProvidersConfig =
        serde_json::from_slice(&data).map_err(|_| "AI 服务配置文件损坏，未覆盖原文件。")?;
    validate_config(&mut config)?;
    Ok(Some(config))
}

pub(super) fn write_config_file(path: &Path, config: &AiProvidersConfig) -> Result<(), String> {
    let mut checked = config.clone();
    validate_config(&mut checked)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|_| "无法创建 AI 配置目录。")?;
    }
    let data = serde_json::to_vec_pretty(&checked).map_err(|_| "无法生成 AI 服务配置数据。")?;
    if data.len() as u64 > MAX_CONFIG_SIZE {
        return Err("AI 服务配置文件超过大小上限。".into());
    }
    crate::files::atomic_write_checked(path, &data, || Ok(()))
}

fn config_dirs(app: &AppHandle) -> Result<(PathBuf, PathBuf), String> {
    let config_dir = app
        .path()
        .app_config_dir()
        .map_err(|_| "无法定位 AI 配置目录。")?;
    fs::create_dir_all(&config_dir).map_err(|_| "无法创建 AI 配置目录。")?;
    let local_dir = local::directory(app)?;
    Ok((config_dir, local_dir))
}

fn with_registry<T>(
    app: &AppHandle,
    operation: impl FnOnce(&Path, &Path, &dyn CredentialBackend) -> Result<T, String>,
) -> Result<T, String> {
    let reg_state = app.state::<AiRegistryState>();
    let _guard = reg_state.lock.lock().map_err(|_| "AI 配置正在使用。")?;
    let (config_dir, local_dir) = config_dirs(app)?;
    let _file_lock = local::lock(&config_dir.join(CONFIG_FILENAME))?;
    let api_state = app.state::<ApiState>();
    operation(&config_dir, &local_dir, &api_state.secrets)
}

fn save_provider_inner(
    config_dir: &Path,
    local_dir: &Path,
    backend: &dyn CredentialBackend,
    mut provider: AiProvider,
    credential: Option<AiCredentialInput>,
) -> Result<AiProviderSaveResult, String> {
    validate_provider(&mut provider)?;
    let mut config = load_or_migrate_with_paths(config_dir, local_dir, backend)?;
    let config_path = config_dir.join(CONFIG_FILENAME);

    let previous = config
        .providers
        .iter()
        .find(|p| p.id == provider.id)
        .cloned();

    if previous
        .as_ref()
        .is_some_and(|old| old.protocol == AiProtocol::ChatgptOauth)
        && provider.protocol != AiProtocol::ChatgptOauth
    {
        return Err("ChatGPT 订阅为内置系统服务，协议类型不可修改。".into());
    }

    let new_binding = provider_binding(&provider)?;
    let parsed_credential = if let Some(cred) = credential {
        if provider.auth == AuthMode::None || provider.protocol == AiProtocol::ChatgptOauth {
            return Err("当前服务不需要保存 API 密钥。".into());
        }
        let base = normalize_provider_base_url(provider.protocol, &provider.base_url)?;
        reject_placeholder_base(&base)?;
        Some((Secret::from_key(cred.key)?, cred.session_only))
    } else {
        None
    };

    if let Some(slot) = config.providers.iter_mut().find(|p| p.id == provider.id) {
        *slot = provider.clone();
    } else {
        if config.providers.len() >= MAX_PROVIDERS {
            return Err("AI 服务数量已达上限（最多 40 个）。".into());
        }
        config.providers.push(provider.clone());
    }

    validate_config(&mut config)?;
    let snapshot = config.clone();
    if let Some((secret, session_only)) = parsed_credential {
        backend.save_with_config(
            &new_binding,
            secret,
            session_only,
            Box::new(move || write_config_file(&config_path, &snapshot)),
        )?;
    } else {
        write_config_file(&config_path, &config)?;
    }

    let mut warning = None;
    if let Some(old) = previous {
        if old.auth != AuthMode::None {
            if let Ok(old_binding) = provider_binding(&old) {
                if old_binding != new_binding && backend.delete(&old_binding).is_err() {
                    warning = Some(
                        "配置已保存，但旧地址绑定的密钥无法从 Windows 凭据管理器自动清除。"
                            .to_string(),
                    );
                }
            }
        }
    }

    let secret_status = if provider.auth == AuthMode::None {
        SecretStatus {
            mode: "missing",
            available: false,
        }
    } else {
        backend.status(&new_binding)
    };

    Ok(AiProviderSaveResult {
        config,
        secret_status,
        warning,
    })
}

fn delete_provider_inner(
    config_dir: &Path,
    local_dir: &Path,
    backend: &dyn CredentialBackend,
    provider_id: &str,
) -> Result<AiProviderDeleteResult, String> {
    let mut config = load_or_migrate_with_paths(config_dir, local_dir, backend)?;
    let Some(removed) = config.providers.iter().find(|p| p.id == provider_id).cloned() else {
        return Err("找不到要删除的 AI 服务配置。".into());
    };
    if removed.protocol == AiProtocol::ChatgptOauth {
        return Err("ChatGPT 订阅为内置系统服务，不支持删除（可将其关闭）。".into());
    }

    config.providers.retain(|p| p.id != provider_id);
    if config
        .default_chat
        .as_ref()
        .is_some_and(|s| s.provider_id == provider_id)
    {
        config.default_chat = None;
    }
    if config
        .default_translation
        .as_ref()
        .is_some_and(|s| s.provider_id == provider_id)
    {
        config.default_translation = None;
    }

    write_config_file(&config_dir.join(CONFIG_FILENAME), &config)?;

    let warning = if removed.auth != AuthMode::None {
        provider_binding(&removed)
            .ok()
            .and_then(|binding| backend.delete(&binding).err())
            .map(|_| "服务已删除，但对应密钥无法从 Windows 凭据管理器清除。".to_string())
    } else {
        None
    };

    Ok(AiProviderDeleteResult { config, warning })
}

fn set_defaults_inner(
    config_dir: &Path,
    local_dir: &Path,
    backend: &dyn CredentialBackend,
    patch: AiDefaultsPatch,
) -> Result<AiProvidersConfig, String> {
    let mut config = load_or_migrate_with_paths(config_dir, local_dir, backend)?;
    if let Some(next_chat) = patch.default_chat {
        if let Some(sel) = &next_chat {
            let provider = config
                .providers
                .iter()
                .find(|p| p.id == sel.provider_id)
                .ok_or("找不到所选的默认对话服务。")?;
            if provider.protocol.is_dedicated_translation() {
                return Err("专用机器翻译服务不能设为默认对话服务。".into());
            }
        }
        config.default_chat = next_chat;
    }
    if let Some(next_translation) = patch.default_translation {
        if let Some(sel) = &next_translation {
            let provider = config
                .providers
                .iter()
                .find(|p| p.id == sel.provider_id)
                .ok_or("找不到所选的默认翻译服务。")?;
            if provider.protocol == AiProtocol::ChatgptOauth {
                return Err("ChatGPT 订阅暂不支持作为翻译引擎。".into());
            }
        }
        config.default_translation = next_translation;
    }
    validate_config(&mut config)?;
    write_config_file(&config_dir.join(CONFIG_FILENAME), &config)?;
    Ok(config)
}

/// 供 `chat.rs` 与 `translation.rs` 读取统一注册表中的已保存服务配置及对应 v2 密钥。
pub fn resolve_saved_provider(
    app: &AppHandle,
    provider_id: &str,
) -> Result<(AiProvider, Option<Secret>), String> {
    with_registry(app, |config_dir, local_dir, backend| {
        let config = load_or_migrate_with_paths(config_dir, local_dir, backend)?;
        let provider = config
            .providers
            .iter()
            .find(|p| p.id == provider_id)
            .cloned()
            .ok_or("找不到所选 AI 服务配置。")?;
        if !matches!(provider.protocol, AiProtocol::Ollama | AiProtocol::ChatgptOauth) {
            let base = normalize_provider_base_url(provider.protocol, &provider.base_url)?;
            reject_placeholder_base(&base)?;
        }
        let secret = if provider.auth == AuthMode::None
            || provider.protocol == AiProtocol::ChatgptOauth
        {
            None
        } else {
            let binding = provider_binding(&provider)?;
            Some(
                backend
                    .try_read(&binding)?
                    .ok_or("请先在「AI 服务与模型」设置中为此服务保存 API 密钥。")?,
            )
        };
        Ok((provider, secret))
    })
}

fn resolve_provider_and_secret(
    app: &AppHandle,
    provider_id: &str,
    draft_provider: Option<AiProvider>,
    draft_key: Option<String>,
) -> Result<(AiProvider, Option<Secret>), String> {
    with_registry(app, |config_dir, local_dir, backend| {
        let config = load_or_migrate_with_paths(config_dir, local_dir, backend)?;
        let saved = config.providers.iter().find(|p| p.id == provider_id).cloned();

        let provider = match draft_provider {
            Some(mut draft) => {
                validate_provider(&mut draft)?;
                draft
            }
            None => saved.clone().ok_or("找不到所选 AI 服务配置。")?,
        };

        let secret = if provider.auth == AuthMode::None
            || provider.protocol == AiProtocol::ChatgptOauth
        {
            if draft_key.as_ref().is_some_and(|k| !k.trim().is_empty()) {
                return Err("免密钥服务不接受 API 密钥。".into());
            }
            None
        } else if let Some(key) = draft_key.filter(|k| !k.is_empty()) {
            Some(Secret::from_key(key)?)
        } else {
            let target_binding = provider_binding(&provider)?;
            let can_reuse_saved = saved
                .as_ref()
                .and_then(|s| provider_binding(s).ok())
                .is_some_and(|saved_b| saved_b == target_binding);
            if !can_reuse_saved {
                return Err("服务地址或鉴权方式已修改，请填写测试密钥或先保存配置。".into());
            }
            Some(
                backend
                    .try_read(&target_binding)?
                    .ok_or("请先为此服务保存或填写 API 密钥。")?,
            )
        };

        Ok((provider, secret))
    })
}


#[tauri::command]
pub fn ai_config_load(app: AppHandle) -> Result<AiProvidersConfig, String> {
    with_registry(&app, |config_dir, local_dir, backend| {
        load_or_migrate_with_paths(config_dir, local_dir, backend)
    })
}

#[tauri::command]
pub fn ai_provider_save(
    app: AppHandle,
    provider: AiProvider,
    credential: Option<AiCredentialInput>,
) -> Result<AiProviderSaveResult, String> {
    with_registry(&app, |config_dir, local_dir, backend| {
        save_provider_inner(config_dir, local_dir, backend, provider, credential)
    })
}

#[tauri::command]
pub fn ai_provider_delete(
    app: AppHandle,
    provider_id: String,
) -> Result<AiProviderDeleteResult, String> {
    with_registry(&app, |config_dir, local_dir, backend| {
        delete_provider_inner(config_dir, local_dir, backend, &provider_id)
    })
}

#[tauri::command]
pub fn ai_provider_secret_status(
    app: AppHandle,
    provider_id: String,
) -> Result<SecretStatus, String> {
    with_registry(&app, |config_dir, local_dir, backend| {
        let config = load_or_migrate_with_paths(config_dir, local_dir, backend)?;
        let provider = config
            .providers
            .iter()
            .find(|p| p.id == provider_id)
            .ok_or("找不到所选 AI 服务配置。")?;
        if provider.auth == AuthMode::None || provider.protocol == AiProtocol::ChatgptOauth {
            return Ok(SecretStatus {
                mode: "missing",
                available: false,
            });
        }
        Ok(backend.status(&provider_binding(provider)?))
    })
}

#[tauri::command]
pub fn ai_provider_secret_delete(
    app: AppHandle,
    provider_id: String,
) -> Result<SecretStatus, String> {
    with_registry(&app, |config_dir, local_dir, backend| {
        let config = load_or_migrate_with_paths(config_dir, local_dir, backend)?;
        let provider = config
            .providers
            .iter()
            .find(|p| p.id == provider_id)
            .ok_or("找不到所选 AI 服务配置。")?;
        if provider.auth == AuthMode::None || provider.protocol == AiProtocol::ChatgptOauth {
            return Ok(SecretStatus {
                mode: "missing",
                available: false,
            });
        }
        backend.delete(&provider_binding(provider)?)
    })
}

#[tauri::command]
pub async fn ai_provider_models(
    app: AppHandle,
    provider_id: String,
    draft_provider: Option<AiProvider>,
    draft_key: Option<String>,
) -> Result<Vec<String>, String> {
    let (provider, secret) =
        resolve_provider_and_secret(&app, &provider_id, draft_provider, draft_key)?;
    tauri::async_runtime::spawn_blocking(move || fetch_provider_models_blocking(provider, secret))
        .await
        .map_err(|_| "拉取模型列表的任务意外结束。".to_string())?
}

#[tauri::command]
pub async fn ai_provider_test(
    app: AppHandle,
    provider_id: String,
    model_id: Option<String>,
    mode: Option<String>,
    draft_provider: Option<AiProvider>,
    draft_key: Option<String>,
) -> Result<AiProviderTestResult, String> {
    let (provider, secret) =
        resolve_provider_and_secret(&app, &provider_id, draft_provider, draft_key)?;
    tauri::async_runtime::spawn_blocking(move || {
        test_provider_blocking(provider, secret, model_id, mode)
    })
    .await
    .map_err(|_| "连通性测试任务意外结束。".to_string())?
}

#[tauri::command]
pub fn ai_set_defaults(app: AppHandle, patch: AiDefaultsPatch) -> Result<AiProvidersConfig, String> {
    with_registry(&app, |config_dir, local_dir, backend| {
        set_defaults_inner(config_dir, local_dir, backend, patch)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::migrate::LegacyChatApiProfile;
    use crate::{
        translation,
        translation_protocol::{self as dedicated, Protocol as DedicatedProtocol},
    };
    use serde_json::json;
    use std::collections::HashMap;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct TempEnv {
        root: PathBuf,
        config_dir: PathBuf,
        local_dir: PathBuf,
    }

    impl TempEnv {
        fn new(label: &str) -> Self {
            static SEQ: AtomicU64 = AtomicU64::new(0);
            let root = std::env::temp_dir().join(format!(
                "pdfreader-ai-registry-{label}-{}-{}",
                std::process::id(),
                SEQ.fetch_add(1, Ordering::Relaxed)
            ));
            let config_dir = root.join("config");
            let local_dir = root.join("local");
            fs::create_dir_all(&config_dir).unwrap();
            fs::create_dir_all(&local_dir).unwrap();
            Self {
                root,
                config_dir,
                local_dir,
            }
        }
    }

    impl Drop for TempEnv {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[derive(Default)]
    struct MockCredentials {
        items: Mutex<HashMap<String, (Vec<u8>, bool)>>,
    }

    impl MockCredentials {
        fn insert(&self, binding: &str, key: &str) {
            self.items
                .lock()
                .unwrap()
                .insert(binding.to_owned(), (key.as_bytes().to_vec(), false));
        }
        fn read_str(&self, binding: &str) -> Option<String> {
            self.items
                .lock()
                .unwrap()
                .get(binding)
                .map(|(v, _)| String::from_utf8(v.clone()).unwrap())
        }
    }

    impl CredentialBackend for MockCredentials {
        fn try_read(&self, binding: &str) -> Result<Option<Secret>, String> {
            Ok(self
                .items
                .lock()
                .unwrap()
                .get(binding)
                .map(|(v, _)| Secret(v.clone())))
        }

        fn save(
            &self,
            binding: &str,
            secret: Secret,
            session_only: bool,
        ) -> Result<SecretStatus, String> {
            let mode = if session_only { "session" } else { "credential" };
            self.items
                .lock()
                .unwrap()
                .insert(binding.to_owned(), (secret.0.clone(), session_only));
            Ok(SecretStatus {
                mode,
                available: true,
            })
        }

        fn save_with_config(
            &self,
            binding: &str,
            secret: Secret,
            session_only: bool,
            commit: Box<dyn FnOnce() -> Result<(), String> + '_>,
        ) -> Result<(), String> {
            let previous = self.items.lock().unwrap().get(binding).cloned();
            self.items
                .lock()
                .unwrap()
                .insert(binding.to_owned(), (secret.0.clone(), session_only));
            if let Err(err) = commit() {
                let mut guard = self.items.lock().unwrap();
                match previous {
                    Some(prev) => {
                        guard.insert(binding.to_owned(), prev);
                    }
                    None => {
                        guard.remove(binding);
                    }
                }
                return Err(err);
            }
            Ok(())
        }

        fn status(&self, binding: &str) -> SecretStatus {
            match self.items.lock().unwrap().get(binding) {
                Some((_, true)) => SecretStatus {
                    mode: "session",
                    available: true,
                },
                Some((_, false)) => SecretStatus {
                    mode: "credential",
                    available: true,
                },
                None => SecretStatus {
                    mode: "missing",
                    available: false,
                },
            }
        }

        fn delete(&self, binding: &str) -> Result<SecretStatus, String> {
            self.items.lock().unwrap().remove(binding);
            Ok(SecretStatus {
                mode: "missing",
                available: false,
            })
        }
    }

    #[test]
    fn migrates_legacy_configs_deduplicates_urls_preserves_originals_and_migrates_secrets() {
        let env = TempEnv::new("migrate-merge");
        let creds = MockCredentials::default();

        // 1. 构造旧 api-settings-v1.json（含 DeepSeek、MiMo、自定义中转站、Qwen-MT 与未配置的 example.com）
        let mut trans_cfg = translation::Config::default();
        trans_cfg.active_id = "mimo".into();
        trans_cfg.profiles.push(translation::Profile {
            id: "relay-trans".into(),
            name: "我的中转站".into(),
            provider: "custom".into(),
            base_url: "https://relay.example.org/v1/".into(),
            model: "gpt-4o-mini".into(),
            auth: "bearer".into(),
            preset_id: None,
            specialized: None,
        });
        trans_cfg.profiles.push(translation::Profile {
            id: "qwen-mt-1".into(),
            name: "百炼 Qwen-MT".into(),
            provider: "custom".into(),
            base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1".into(),
            model: "qwen-mt-plus".into(),
            auth: "bearer".into(),
            preset_id: Some("qwen-mt".into()),
            specialized: Some(dedicated::Settings {
                protocol: DedicatedProtocol::QwenMt,
                source_language: "auto".into(),
                target_language: "zh".into(),
                region: String::new(),
            }),
        });
        let trans_path = env.config_dir.join("api-settings-v1.json");
        let trans_bytes = serde_json::to_vec_pretty(&trans_cfg).unwrap();
        fs::write(&trans_path, &trans_bytes).unwrap();

        // 保存旧翻译凭据（MiMo 与 relay-trans）
        let mimo_v1 = translation::binding(&trans_cfg.profiles[1]).unwrap();
        let relay_v1 = translation::binding(&trans_cfg.profiles[3]).unwrap();
        creds.insert(&mimo_v1, "dummy-mimo-key");
        creds.insert(&relay_v1, "dummy-relay-key");

        // 2. 构造旧 chat-api-profiles-v1.json（含与 relay-trans 相同 URL+auth 的重复项，以及一个独立服务）
        let chat_profiles = json!([
            {
                "id": "relay-chat",
                "name": "对话中转站",
                "baseUrl": "https://relay.example.org/v1",
                "model": "claude-sonnet-4-6",
                "auth": "bearer",
                "streaming": true
            },
            {
                "id": "silicon",
                "name": "硅基流动",
                "baseUrl": "https://api.siliconflow.cn/v1",
                "model": "Qwen/Qwen2.5-72B-Instruct",
                "auth": "bearer",
                "streaming": true
            }
        ]);
        let chat_api_path = env.config_dir.join("chat-api-profiles-v1.json");
        let chat_api_bytes = serde_json::to_vec_pretty(&chat_profiles).unwrap();
        fs::write(&chat_api_path, &chat_api_bytes).unwrap();

        let silicon_legacy = LegacyChatApiProfile {
            id: "silicon".into(),
            name: "硅基流动".into(),
            base_url: "https://api.siliconflow.cn/v1".into(),
            model: "Qwen/Qwen2.5-72B-Instruct".into(),
            auth: "bearer".into(),
            streaming: true,
        };
        let silicon_v1 = silicon_legacy.v1_binding("https://api.siliconflow.cn/v1");
        creds.insert(&silicon_v1, "dummy-silicon-key");

        // 3. 构造旧 preferences.json（默认对话指向 compatible + relay-chat，同时存在旧 Anthropic 对话密钥）
        let chat_v2_dir = env.local_dir.join("chat-v2");
        fs::create_dir_all(&chat_v2_dir).unwrap();
        let prefs_path = chat_v2_dir.join("preferences.json");
        local::write(
            &prefs_path,
            0,
            json!({
                "provider": "compatible",
                "apiProfileId": "relay-chat",
                "ollamaPort": 11434,
                "models": {
                    "openai": "gpt-5-mini",
                    "anthropic": "claude-sonnet-4-6",
                    "ollama": "",
                    "chatgpt": "",
                    "compatible": "claude-sonnet-4-6"
                }
            }),
            |_, _| Ok(()),
        )
        .unwrap();
        let prefs_bytes = fs::read(&prefs_path).unwrap();
        creds.insert("chat|https://api.anthropic.com/v1/messages", "dummy-anthropic-key");

        // 执行迁移
        let migrated = load_or_migrate_with_paths(&env.config_dir, &env.local_dir, &creds).unwrap();

        // 验证内置 ChatGPT 订阅存在
        assert!(migrated
            .providers
            .iter()
            .any(|p| p.id == CHATGPT_OAUTH_PROVIDER_ID && p.protocol == AiProtocol::ChatgptOauth));

        // 验证同 (URL, auth) 的 relay-trans 与 relay-chat 已智能合并去重，且两个模型均保留并启用
        let relays: Vec<_> = migrated
            .providers
            .iter()
            .filter(|p| p.base_url == "https://relay.example.org/v1")
            .collect();
        assert_eq!(relays.len(), 1);
        let merged_relay = relays[0];
        let model_ids: Vec<&str> = merged_relay.models.iter().map(|m| m.id.as_str()).collect();
        assert!(model_ids.contains(&"gpt-4o-mini"));
        assert!(model_ids.contains(&"claude-sonnet-4-6"));
        assert!(merged_relay.models.iter().all(|m| m.enabled));

        // 验证未配置的 example.com 占位模板已自动过滤
        assert!(!migrated
            .providers
            .iter()
            .any(|p| p.base_url.contains("example.com")));

        // 验证 Qwen-MT 专用翻译协议保留且 for_chat 恒为 false
        let qwen_mt = migrated
            .providers
            .iter()
            .find(|p| p.protocol == AiProtocol::QwenMt)
            .unwrap();
        assert!(qwen_mt.models.iter().all(|m| !m.for_chat && m.for_translation));

        // 验证默认翻译（MiMo）与默认对话（合并后的 relay + claude-sonnet-4-6）准确还原
        assert_eq!(
            migrated.default_translation,
            Some(AiSelection {
                provider_id: "mimo".into(),
                model_id: "mimo-v2.6-flash".into(),
            })
        );
        assert_eq!(
            migrated.default_chat,
            Some(AiSelection {
                provider_id: merged_relay.id.clone(),
                model_id: "claude-sonnet-4-6".into(),
            })
        );

        // 验证凭据已无损迁移至 v2 键，且旧 v1 凭据完整保留
        let mimo_provider = migrated.providers.iter().find(|p| p.id == "mimo").unwrap();
        let mimo_v2 = provider_binding(mimo_provider).unwrap();
        assert!(mimo_v2.starts_with("v2/provider|mimo|https://api.xiaomimimo.com/v1|api-key|"));
        assert_eq!(creds.read_str(&mimo_v2).as_deref(), Some("dummy-mimo-key"));
        assert_eq!(creds.read_str(&mimo_v1).as_deref(), Some("dummy-mimo-key"));

        let relay_v2 = provider_binding(merged_relay).unwrap();
        assert_eq!(creds.read_str(&relay_v2).as_deref(), Some("dummy-relay-key"));

        let silicon_provider = migrated.providers.iter().find(|p| p.id == "silicon").unwrap();
        assert_eq!(
            creds.read_str(&provider_binding(silicon_provider).unwrap()).as_deref(),
            Some("dummy-silicon-key")
        );

        let anthropic_provider = migrated
            .providers
            .iter()
            .find(|p| p.protocol == AiProtocol::Anthropic)
            .unwrap();
        assert_eq!(
            creds
                .read_str(&provider_binding(anthropic_provider).unwrap())
                .as_deref(),
            Some("dummy-anthropic-key")
        );

        // 验证旧配置文件字节级只读保留、新配置文件与迁移标记已写入且不含任何明文密钥
        assert_eq!(fs::read(&trans_path).unwrap(), trans_bytes);
        assert_eq!(fs::read(&chat_api_path).unwrap(), chat_api_bytes);
        assert_eq!(fs::read(&prefs_path).unwrap(), prefs_bytes);
        assert!(env.config_dir.join(MIGRATED_MARKER).exists());
        let saved_json = fs::read_to_string(env.config_dir.join(CONFIG_FILENAME)).unwrap();
        assert!(!saved_json.contains("dummy-"));

        // 二次加载幂等
        let reloaded = load_or_migrate_with_paths(&env.config_dir, &env.local_dir, &creds).unwrap();
        assert_eq!(reloaded, migrated);
    }

    #[test]
    fn corrupted_config_file_is_never_overwritten_and_secret_fields_are_rejected() {
        let env = TempEnv::new("corrupt");
        let creds = MockCredentials::default();
        let path = env.config_dir.join(CONFIG_FILENAME);
        fs::write(&path, b"{ broken json").unwrap();
        assert!(load_or_migrate_with_paths(&env.config_dir, &env.local_dir, &creds).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"{ broken json");

        // 拒绝在配置 JSON 中夹带 apiKey 字段
        let injected = json!({
            "version": 1,
            "providers": [{
                "id": "bad",
                "name": "Bad",
                "protocol": "openai-compatible",
                "baseUrl": "https://api.example.org/v1",
                "auth": "bearer",
                "enabled": true,
                "streaming": true,
                "models": [],
                "apiKey": "should-fail"
            }]
        });
        assert!(serde_json::from_value::<AiProvidersConfig>(injected).is_err());
    }

    #[test]
    fn atomic_save_delete_defaults_and_custom_anthropic_url_validation_work() {
        let env = TempEnv::new("crud");
        let creds = MockCredentials::default();

        // 首次冷启动生成默认配置
        let initial = load_or_migrate_with_paths(&env.config_dir, &env.local_dir, &creds).unwrap();
        assert!(initial
            .providers
            .iter()
            .any(|p| p.id == CHATGPT_OAUTH_PROVIDER_ID));

        // 新增自定义 Anthropic 中转站（支持非官方域名）并原子保存密钥
        let custom_claude = AiProvider {
            id: "claude-relay".into(),
            name: "Claude 中转站".into(),
            preset_id: Some("anthropic-custom".into()),
            protocol: AiProtocol::Anthropic,
            base_url: "https://claude-proxy.relay.test/v1/".into(),
            auth: AuthMode::Anthropic,
            enabled: true,
            streaming: true,
            models: vec![AiModelEntry {
                id: "claude-sonnet-4-6".into(),
                label: Some("Sonnet 4.6".into()),
                enabled: true,
                for_chat: true,
                for_translation: true,
                reasoning: None,
                token_param: None,
            }],
            compatibility: None,
            specialized: None,
        };
        let saved = save_provider_inner(
            &env.config_dir,
            &env.local_dir,
            &creds,
            custom_claude.clone(),
            Some(AiCredentialInput {
                key: "dummy-claude-relay-key".into(),
                session_only: false,
            }),
        )
        .unwrap();
        assert_eq!(saved.secret_status.mode, "credential");
        assert!(saved.secret_status.available);
        let stored_provider = saved
            .config
            .providers
            .iter()
            .find(|p| p.id == "claude-relay")
            .unwrap();
        assert_eq!(stored_provider.base_url, "https://claude-proxy.relay.test/v1");
        let old_binding = provider_binding(stored_provider).unwrap();
        assert_eq!(
            creds.read_str(&old_binding).as_deref(),
            Some("dummy-claude-relay-key")
        );

        // 设为默认对话与默认翻译（支持局部 patch）
        let updated = set_defaults_inner(
            &env.config_dir,
            &env.local_dir,
            &creds,
            AiDefaultsPatch {
                default_chat: Some(Some(AiSelection {
                    provider_id: "claude-relay".into(),
                    model_id: "claude-sonnet-4-6".into(),
                })),
                default_translation: None,
            },
        )
        .unwrap();
        assert_eq!(
            updated.default_chat.as_ref().unwrap().provider_id,
            "claude-relay"
        );
        assert_eq!(
            updated.default_translation.as_ref().unwrap().provider_id,
            "deepseek"
        );

        // 内置 ChatGPT 订阅禁止删除
        assert!(delete_provider_inner(
            &env.config_dir,
            &env.local_dir,
            &creds,
            CHATGPT_OAUTH_PROVIDER_ID
        )
        .is_err());

        // 删除服务同时清理其默认引用与 v2 凭据
        let deleted =
            delete_provider_inner(&env.config_dir, &env.local_dir, &creds, "claude-relay")
                .unwrap();
        assert!(deleted.config.default_chat.is_none());
        assert!(creds.read_str(&old_binding).is_none());
    }

    #[test]
    fn ollama_legacy_translation_and_chat_port_deduplicate_and_corrupted_legacy_is_preserved() {
        let env = TempEnv::new("ollama-and-legacy-corrupt");
        let creds = MockCredentials::default();

        // 1. 旧翻译含 ollama-local (11434/v1)，旧对话偏好也选 ollama (11434) -> 合并为同一 http://127.0.0.1:11434
        let mut trans_cfg = translation::Config::default();
        trans_cfg.profiles.push(translation::Profile {
            id: "ollama-trans".into(),
            name: "Ollama 本地".into(),
            provider: "custom".into(),
            base_url: "http://localhost:11434/v1".into(),
            model: "qwen3:8b".into(),
            auth: "none".into(),
            preset_id: Some("ollama-local".into()),
            specialized: None,
        });
        fs::write(
            env.config_dir.join("api-settings-v1.json"),
            serde_json::to_vec_pretty(&trans_cfg).unwrap(),
        )
        .unwrap();
        let chat_v2 = env.local_dir.join("chat-v2");
        fs::create_dir_all(&chat_v2).unwrap();
        local::write(
            &chat_v2.join("preferences.json"),
            0,
            json!({
                "provider": "ollama",
                "ollamaPort": 11434,
                "models": { "ollama": "gemma3:latest" }
            }),
            |_, _| Ok(()),
        )
        .unwrap();

        let migrated = load_or_migrate_with_paths(&env.config_dir, &env.local_dir, &creds).unwrap();
        let ollamalist: Vec<_> = migrated
            .providers
            .iter()
            .filter(|p| p.protocol == AiProtocol::Ollama)
            .collect();
        assert_eq!(ollamalist.len(), 1);
        assert_eq!(ollamalist[0].base_url, "http://127.0.0.1:11434");
        let ids: Vec<&str> = ollamalist[0].models.iter().map(|m| m.id.as_str()).collect();
        assert!(ids.contains(&"qwen3:8b") && ids.contains(&"gemma3:latest"));
        assert_eq!(
            migrated.default_chat,
            Some(AiSelection {
                provider_id: ollamalist[0].id.clone(),
                model_id: "gemma3:latest".into(),
            })
        );

        // 2. 损坏旧文件在迁移阶段绝不覆盖或破坏原文件
        let corrupt_env = TempEnv::new("legacy-corrupt");
        let bad_legacy = corrupt_env.config_dir.join("api-settings-v1.json");
        fs::write(&bad_legacy, b"corrupted legacy payload").unwrap();
        assert!(load_or_migrate_with_paths(
            &corrupt_env.config_dir,
            &corrupt_env.local_dir,
            &creds
        )
        .is_err());
        assert_eq!(fs::read(&bad_legacy).unwrap(), b"corrupted legacy payload");
        assert!(!corrupt_env.config_dir.join(CONFIG_FILENAME).exists());
    }
}
