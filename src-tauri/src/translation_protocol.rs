use crate::{ai_http, openai_compat, secrets::Secret};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashSet, sync::{OnceLock, atomic::AtomicBool}, time::Duration};
use url::Url;

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Protocol { GoogleCloud, Azure, Deepl, Libretranslate, Anthropic, QwenMt }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BailianCatalog {
    models: Vec<String>, languages: Vec<QwenMtLanguage>, english_target_sample: String,
    shared_hosts: Vec<String>, workspace_regions: Vec<String>, stream_only_chat_models: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QwenMtLanguage { code: String, name: String, lite_name: Option<String> }

// Model Studio publishes a smaller language set for qwen-mt-lite.
fn bailian_catalog() -> &'static BailianCatalog {
    static CATALOG: OnceLock<BailianCatalog> = OnceLock::new();
    CATALOG.get_or_init(|| serde_json::from_str(include_str!("../../src/translation/bailian.json"))
        .expect("bundled Bailian catalog"))
}

fn bailian_workspace(host: &str) -> bool {
    let Some((workspace, region)) = host.strip_suffix(".maas.aliyuncs.com").and_then(|domain| domain.split_once('.')) else { return false; };
    !workspace.is_empty() && workspace != "token-plan" && workspace.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') &&
        bailian_catalog().workspace_regions.iter().any(|name| name == region)
}

fn bailian_compatible(url: &Url) -> bool {
    let host = url.host_str().unwrap_or_default();
    url.scheme() == "https" && url.port().is_none() && url.path() == "/compatible-mode/v1" &&
        (bailian_catalog().shared_hosts.iter().any(|name| name == host) || bailian_workspace(host))
}

pub fn bailian_requires_stream(url: &Url, model: &str) -> bool {
    bailian_catalog().stream_only_chat_models.iter().any(|name| name == model.trim()) && bailian_compatible(url)
}

pub fn recognizes_qwen_mt_model(model: &str) -> bool {
    let model = model.trim();
    model.eq_ignore_ascii_case("qwen-mt") || bailian_catalog().models.iter().any(|name| name.eq_ignore_ascii_case(model))
}

pub fn qwen_mt_models() -> Vec<String> {
    bailian_catalog().models.clone()
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    pub protocol: Protocol,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub source_language: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub target_language: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub region: String,
}

impl Protocol {
    pub fn id(self) -> &'static str {
        match self {
            Self::GoogleCloud => "google-cloud", Self::Azure => "azure", Self::Deepl => "deepl",
            Self::Libretranslate => "libretranslate", Self::Anthropic => "anthropic", Self::QwenMt => "qwen-mt",
        }
    }

    pub fn requires_model(self) -> bool { matches!(self, Self::Anthropic | Self::QwenMt) }

    pub fn uses_service_languages(self) -> bool { self != Self::Anthropic }

    pub fn supports_stream(self) -> bool { self == Self::Anthropic }

    pub fn for_preset(id: &str) -> Option<Self> {
        [Self::GoogleCloud, Self::Azure, Self::Deepl, Self::Libretranslate, Self::Anthropic, Self::QwenMt].into_iter()
            .find(|protocol| protocol.id() == id || *protocol == Self::Deepl && id == "deepl-pro")
    }

    pub fn accepts_auth(self, auth: &str) -> bool {
        match self {
            Self::GoogleCloud => auth == "google-key", Self::Azure => auth == "azure-key",
            Self::Deepl => auth == "deepl-key", Self::Anthropic => auth == "anthropic",
            Self::Libretranslate => matches!(auth, "none" | "libre-key"),
            Self::QwenMt => auth == "bearer",
        }
    }

    pub fn normalize_base(self, raw: &str) -> Result<Url, String> {
        let mut url = openai_compat::normalize_base_url(raw)?;
        let host = url.host_str().unwrap_or_default();
        let path = url.path();
        let azure_custom = host.strip_suffix(".cognitiveservices.azure.com").is_some_and(|name|
            !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'));
        let official = url.scheme() == "https" && url.port().is_none();
        let valid = match self {
            Self::GoogleCloud => official && host == "translation.googleapis.com" && path == "/",
            Self::Azure => official && ((host == "api.cognitive.microsofttranslator.com" && path == "/") ||
                (azure_custom && matches!(path, "/" | "/translator/text/v3.0"))),
            Self::Deepl => official && matches!(host, "api-free.deepl.com" | "api.deepl.com") && path == "/",
            Self::Libretranslate => !["/translate", "/languages", "/detect"].iter().any(|suffix| path.ends_with(suffix)),
            Self::Anthropic => official && host == "api.anthropic.com" && path == "/",
            Self::QwenMt => bailian_compatible(&url),
        };
        if !valid { return Err("此协议的 Base URL 无效，请使用所选服务的基础地址。".into()); }
        if azure_custom && self == Self::Azure { url.set_path("/"); }
        Ok(url)
    }
}

impl Settings {
    pub fn region(&self) -> Option<String> {
        let region = self.region.trim().to_ascii_lowercase();
        (!region.is_empty() && region != "global").then_some(region)
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.protocol != Protocol::Azure && !self.region.is_empty() || self.region.len() > 40 ||
            !self.region.trim().bytes().all(|b| b.is_ascii_alphanumeric()) {
            return Err("请填写有效的 Azure 资源区域，例如 eastasia。".into());
        }
        if self.protocol.uses_service_languages() {
            if !self.target_language.trim().is_empty() { self.pair()?; }
            else if !self.source_language.trim().is_empty() && !self.source_language.trim().eq_ignore_ascii_case("auto") {
                language_code(self.protocol, self.source_language.trim(), false)?;
            }
        } else if !self.source_language.is_empty() || !self.target_language.is_empty() {
            return Err("请在翻译偏好中设置 AI 的目标语言。".into());
        }
        Ok(())
    }

    fn pair(&self) -> Result<(Option<String>, String), String> {
        let source = self.source_language.trim();
        let source = if source.is_empty() || source.eq_ignore_ascii_case("auto") { None }
            else { Some(language_code(self.protocol, source, false)?) };
        let target = language_code(self.protocol, self.target_language.trim(), true)?;
        if source.as_deref().is_some_and(|source| source.eq_ignore_ascii_case(&target)) {
            return Err("源语言和目标语言相同，请更换其中一项。".into());
        }
        Ok((source, target))
    }

    pub fn qwen_mt_pair(&self, model: &str) -> Result<(Option<&'static str>, &'static str), String> {
        let catalog = bailian_catalog();
        if !catalog.models.iter().any(|name| name == model) { return Err("请选择支持的 Qwen-MT 模型。".into()); }
        let (source, target) = self.pair()?;
        let name = |code: &str| catalog.languages.iter().find(|language| language.code == code)
            .and_then(|language| if model == "qwen-mt-lite" { language.lite_name.as_deref() } else { Some(language.name.as_str()) })
            .ok_or_else(|| "所选 Qwen-MT 模型不支持该语言。".to_string());
        Ok((source.as_deref().map(name).transpose()?, name(&target)?))
    }

    pub fn qwen_mt_sample(&self) -> &'static str {
        if self.target_language == "en" { &bailian_catalog().english_target_sample } else { "The sky is blue." }
    }

    pub fn request(&self, base: &Url, kind: &str, text: &str, auth: &str, secret: Option<&Secret>) -> Result<Request, String> {
        let protocol = self.protocol;
        if kind == "languages" && protocol == Protocol::Libretranslate {
            return Ok(Request { url: openai_compat::endpoint_url(base, "languages")?, auth: "none", region: None, body: None });
        }
        if protocol.requires_model() || !matches!(kind, "test" | "translate") {
            return Err("此翻译协议不支持所选操作。".into());
        }
        let (source, target) = if kind == "test" {
            // The translation sample is English. Use auto so a saved source choice doesn't relabel the sample.
            let (_, target) = self.pair()?;
            (None, target)
        } else { self.pair()? };
        let (endpoint, transport_auth, mut body) = match protocol {
            Protocol::GoogleCloud => ("language/translate/v2", "google-key", json!({"q":[text],"target":target,"format":"text"})),
            Protocol::Azure => {
                if text.chars().count() > 50_000 { return Err("Azure 单次最多 50,000 个字符，请缩短选区。".into()); }
                let path = if base.host_str() == Some("api.cognitive.microsofttranslator.com") { "translate" } else { "translator/text/v3.0/translate" };
                (path, "azure-key", json!([{"Text":text}]))
            }
            Protocol::Deepl => ("v2/translate", "deepl-key", json!({"text":[text],"target_lang":target,"show_billed_characters":true})),
            Protocol::Libretranslate => ("translate", "none", json!({"q":text,"source":source.as_deref().unwrap_or("auto"),"target":target,"format":"text"})),
            Protocol::Anthropic | Protocol::QwenMt => unreachable!(),
        };
        let mut url = openai_compat::endpoint_url(base, endpoint)?;
        match protocol {
            Protocol::GoogleCloud | Protocol::Deepl => {
                let key = if protocol == Protocol::GoogleCloud { "source" } else { "source_lang" };
                if let Some(source) = source { body[key] = json!(source); }
            }
            Protocol::Azure => {
                let mut query = url.query_pairs_mut();
                query.append_pair("api-version", "3.0").append_pair("to", &target).append_pair("textType", "plain");
                if let Some(source) = source { query.append_pair("from", &source); }
            }
            Protocol::Libretranslate if auth == "libre-key" => {
                let secret = secret.ok_or("未配置密钥")?;
                body["api_key"] = json!(std::str::from_utf8(&secret.0).map_err(|_| "密钥编码无效")?);
            }
            _ => {}
        }
        let body = serde_json::to_vec(&body).map_err(|_| "无法生成翻译请求。")?;
        match protocol {
            Protocol::GoogleCloud if body.len() > 100_000 => return Err("Google Cloud Basic 请求体超过 100 KB，请缩短选区。".into()),
            // The app's text cap leaves space for the headers in DeepL's total request limit.
            Protocol::Deepl if body.len() > 112 * 1024 => return Err("DeepL 请求大小超限，请缩短选区。".into()),
            _ => {}
        }
        Ok(Request { url, auth: transport_auth, region: self.region(), body: Some(body) })
    }

    pub fn validate_libre_pair(&self, available: &[Language], is_test: bool) -> Result<(), String> {
        let (source, target) = self.pair()?;
        if !available.iter().any(|item| item.code == target) {
            return Err("LibreTranslate 实例未安装目标语言。请读取语言列表后重新选择。".into());
        }
        if let Some(source) = source.as_ref().filter(|_| !is_test) {
            if !available.iter().any(|item| &item.code == source && item.targets.contains(&target)) {
                return Err("LibreTranslate 实例不支持此语言组合。请读取语言列表后重新选择。".into());
            }
        } else if !available.iter().any(|item| item.code != target && item.targets.contains(&target)) {
            return Err("LibreTranslate 实例的已安装模型无法翻译到所选目标语言。".into());
        }
        Ok(())
    }
}

fn valid_code(value: &str) -> bool {
    value.len() <= 24 && value.split('-').enumerate().all(|(index, part)|
        !part.is_empty() && part.len() <= 8 && part.bytes().all(|b| b.is_ascii_alphabetic() || index > 0 && b.is_ascii_digit()))
}

fn language_code(protocol: Protocol, raw: &str, target: bool) -> Result<String, String> {
    if protocol == Protocol::QwenMt {
        return bailian_catalog().languages.iter().find(|language| language.code == raw)
            .map(|language| language.code.clone()).ok_or_else(|| "请选择 Qwen-MT 支持的语言。".into());
    }
    let code = match raw {
        "简体中文" | "中文" => "zh-hans".into(),
        "繁體中文" | "繁体中文" => "zh-hant".into(),
        "英语" | "英文" => "en".into(),
        _ => raw.to_ascii_lowercase(),
    };
    if code == "auto" || !valid_code(&code) { return Err("请选择提供商支持的语言，或填写有效的语言代码。".into()); }
    let simplified = matches!(code.as_str(), "zh" | "zh-cn" | "zh-hans");
    let traditional = matches!(code.as_str(), "zh-tw" | "zh-hant" | "zt");
    let mapped = match protocol {
        Protocol::GoogleCloud if simplified => "zh-CN".into(),
        Protocol::GoogleCloud if traditional => "zh-TW".into(),
        Protocol::Azure if simplified => "zh-Hans".into(),
        Protocol::Azure if traditional => "zh-Hant".into(),
        Protocol::Libretranslate if simplified => "zh".into(),
        Protocol::Libretranslate if traditional => "zt".into(),
        Protocol::Deepl if (simplified || traditional) && !target => "ZH".into(),
        Protocol::Deepl if simplified => "ZH-HANS".into(),
        Protocol::Deepl if traditional => "ZH-HANT".into(),
        Protocol::Deepl if target && code == "en" => "EN-US".into(),
        Protocol::Deepl if target && code == "pt" => "PT-BR".into(),
        Protocol::Deepl if !target => code.split('-').next().unwrap_or_default().to_ascii_uppercase(),
        Protocol::Deepl => code.to_ascii_uppercase(),
        _ => code,
    };
    Ok(mapped)
}

pub struct Request {
    pub url: Url,
    pub auth: &'static str,
    pub region: Option<String>,
    pub body: Option<Vec<u8>>,
}

impl Request {
    pub fn send(self, secret: Option<&Secret>, cancel: &AtomicBool, timeout: Duration) -> Result<ai_http::Response, String> {
        if self.auth == "azure-key" {
            ai_http::request_azure(&self.url, secret, self.region.as_deref(), self.body, cancel, timeout)
        } else {
            ai_http::request(&self.url, self.auth, secret, self.body, cancel, timeout)
        }
    }
}

#[derive(Serialize)]
pub struct Language { pub code: String, pub name: String, pub targets: Vec<String> }

pub fn languages(response: ai_http::Response) -> Result<Vec<Language>, String> {
    check_status(Protocol::Libretranslate, &response)?;
    let items: Vec<Value> = serde_json::from_slice(&response.body).map_err(|_| "无法读取 LibreTranslate 语言列表。")?;
    let mut seen = HashSet::new();
    let languages: Vec<_> = items.iter().filter_map(|item| {
        let code = item["code"].as_str().filter(|code| valid_code(code))?;
        let name = item["name"].as_str().filter(|name| !name.trim().is_empty() && name.len() <= 128)?;
        let targets = item["targets"].as_array()?.iter().filter_map(Value::as_str)
            .filter(|code| valid_code(code)).take(500).map(str::to_owned).collect();
        seen.insert(code).then(|| Language { code: code.into(), name: name.into(), targets })
    }).take(500).collect();
    if languages.is_empty() { return Err("LibreTranslate 未返回已安装的语言。".into()); }
    Ok(languages)
}

pub fn check_status(protocol: Protocol, response: &ai_http::Response) -> Result<(), String> {
    match (protocol, response.status) {
        (Protocol::GoogleCloud, 403) if serde_json::from_slice::<Value>(&response.body).is_ok_and(|value|
            value["error"]["errors"].as_array().is_some_and(|errors| errors.iter().any(|error|
                matches!(error["reason"].as_str(), Some("dailyLimitExceeded" | "userRateLimitExceeded" | "rateLimitExceeded" | "quotaExceeded"))))) =>
            Err("403：Google Cloud 翻译配额已达上限，请检查项目用量和配额。".into()),
        (Protocol::Azure, 401 | 403) => Err(format!("{}：Azure 鉴权失败，请核对资源密钥、区域和资源端点。", response.status)),
        (Protocol::Deepl, 456) => Err("456：DeepL 翻译额度已用完，请检查账户用量。".into()),
        (Protocol::Anthropic, 529) => Err("529：Anthropic 服务过载，可稍后手动重试。".into()),
        (protocol, 400 | 422) if protocol.uses_service_languages() => Err(format!("{}：翻译服务拒绝请求，请核对语言组合与单次文本长度。", response.status)),
        (_, 413 | 414) => Err(format!("{}：请求长度超出服务限制，请缩短选区。", response.status)),
        _ => openai_compat::check_http_status(response.status),
    }
}

pub fn machine_response(protocol: Protocol, response: ai_http::Response) -> Result<(String, Option<String>, Option<u64>), String> {
    check_status(protocol, &response)?;
    let value: Value = serde_json::from_slice(&response.body).map_err(|_| "服务没有返回有效的翻译数据。")?;
    let (text, detected, billed) = match protocol {
        Protocol::GoogleCloud => {
            let row = &value["data"]["translations"][0];
            (&row["translatedText"], &row["detectedSourceLanguage"], None)
        }
        Protocol::Azure => (&value[0]["translations"][0]["text"], &value[0]["detectedLanguage"]["language"], None),
        Protocol::Deepl => {
            let row = &value["translations"][0];
            (&row["text"], &row["detected_source_language"], row["billed_characters"].as_u64())
        }
        Protocol::Libretranslate => (&value["translatedText"], &value["detectedLanguage"]["language"], None),
        Protocol::Anthropic | Protocol::QwenMt => return Err("服务返回了不支持的译文格式。".into()),
    };
    let text = text.as_str().filter(|text| !text.trim().is_empty()).ok_or("服务没有返回完整译文。")?;
    let detected = detected.as_str().filter(|code| valid_code(code)).map(str::to_owned);
    Ok((text.into(), detected, billed))
}

pub fn anthropic_response(response: ai_http::Response) -> Result<(String, String, Option<Value>), String> {
    check_status(Protocol::Anthropic, &response)?;
    let value: Value = serde_json::from_slice(&response.body).map_err(|_| "Anthropic 返回了无效的消息。")?;
    match value["stop_reason"].as_str() {
        Some("end_turn" | "stop_sequence") => {}
        Some("max_tokens") => return Err("Anthropic 译文被截断，请缩短选区或提高输出上限。".into()),
        Some("refusal") => return Err("Anthropic 拒绝生成译文。".into()),
        _ => return Err("Anthropic 消息未正常结束，译文未保存。".into()),
    }
    let text = value["content"].as_array().into_iter().flatten().filter(|block| block["type"] == "text")
        .filter_map(|block| block["text"].as_str()).collect::<String>();
    if text.trim().is_empty() { return Err("Anthropic 没有返回正式译文。".into()); }
    Ok((text, value["model"].as_str().unwrap_or_default().into(), anthropic_usage(&value["usage"])))
}

pub fn anthropic_usage(value: &Value) -> Option<Value> {
    let input = value["input_tokens"].as_u64();
    let output = value["output_tokens"].as_u64();
    (input.is_some() || output.is_some()).then(|| json!({"prompt_tokens":input,"completion_tokens":output,
        "total_tokens":input.zip(output).and_then(|(input, output)| input.checked_add(output))}))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings(protocol: Protocol) -> Settings {
        Settings { protocol, source_language: "en".into(), target_language: "zh-Hant".into(), region: String::new() }
    }

    fn response(status: u32, body: Value) -> ai_http::Response {
        ai_http::Response { status, body: serde_json::to_vec(&body).unwrap(), content_type: "application/json".into(), location: None, www_authenticate: None }
    }

    #[test]
    fn qwen_mt_limits_base_urls_to_official_compatible_endpoints() {
        let protocol = Protocol::QwenMt;
        for host in ["dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com", "cn-hongkong.dashscope.aliyuncs.com",
            "dashscope-us.aliyuncs.com", "workspace.cn-beijing.maas.aliyuncs.com"] {
            assert!(protocol.normalize_base(&format!("https://{host}/compatible-mode/v1/")).is_ok());
        }
        for url in ["https://example.com/v1", "https://dashscope.aliyuncs.com.example.com/compatible-mode/v1",
            "https://dashscope.aliyuncs.com:8443/compatible-mode/v1", "https://dashscope.aliyuncs.com/v1",
            "https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
            "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"] {
            assert!(protocol.normalize_base(url).is_err(), "{url}");
        }
    }

    #[test]
    fn machine_requests_keep_long_scientific_text_and_use_documented_routes_and_credentials() {
        let excerpt = "左栏 [12] $x<y$\n| a | b |\n\nRight column & <i> and `code`.\n".repeat(560);
        assert!(excerpt.len() > 30_000 && excerpt.len() < 40_000);
        let secret = Secret::from_key("dummy-fixture".into()).unwrap();
        for (protocol, address, path, auth, key_header, translated_code) in [
            (Protocol::GoogleCloud, "https://translation.googleapis.com", "/language/translate/v2", "google-key", Some("x-goog-api-key: dummy-fixture\r\n"), "zh-TW"),
            (Protocol::Azure, "https://api.cognitive.microsofttranslator.com", "/translate", "azure-key", Some("Ocp-Apim-Subscription-Key: dummy-fixture\r\n"), "zh-Hant"),
            (Protocol::Azure, "https://resource-name.cognitiveservices.azure.com/translator/text/v3.0/", "/translator/text/v3.0/translate", "azure-key", Some("Ocp-Apim-Subscription-Key: dummy-fixture\r\n"), "zh-Hant"),
            (Protocol::Deepl, "https://api-free.deepl.com", "/v2/translate", "deepl-key", Some("Authorization: DeepL-Auth-Key dummy-fixture\r\n"), "ZH-HANT"),
            (Protocol::Deepl, "https://api.deepl.com", "/v2/translate", "deepl-key", Some("Authorization: DeepL-Auth-Key dummy-fixture\r\n"), "ZH-HANT"),
            (Protocol::Libretranslate, "http://127.0.0.1:5891/local", "/local/translate", "libre-key", None, "zt"),
        ] {
            let mut settings = settings(protocol);
            if protocol == Protocol::Azure { settings.region = " EastAsia ".into(); }
            settings.validate().unwrap();
            let base = protocol.normalize_base(address).unwrap();
            let request = settings.request(&base, "translate", &excerpt, auth, Some(&secret)).unwrap();
            assert_eq!(request.url.path(), path);
            assert!(!request.url.as_str().contains("dummy-fixture") && !request.url.as_str().contains("column"));
            assert_eq!(openai_compat::auth_header(request.auth, Some(&secret)).unwrap().as_deref(), key_header);
            let body: Value = serde_json::from_slice(&request.body.unwrap()).unwrap();
            match protocol {
                Protocol::GoogleCloud => assert_eq!(body, json!({"q":[excerpt], "format":"text", "source":"en", "target":translated_code})),
                Protocol::Azure => {
                    assert_eq!(request.region.as_deref(), Some("eastasia"));
                    let query: std::collections::HashMap<_, _> = request.url.query_pairs().collect();
                    assert_eq!(query["api-version"], "3.0");
                    assert_eq!(query["from"], "en");
                    assert_eq!(query["to"], translated_code);
                    assert_eq!(query["textType"], "plain");
                    assert_eq!(body, json!([{"Text":excerpt}]));
                }
                Protocol::Deepl => assert_eq!(body, json!({"text":[excerpt], "source_lang":"EN", "target_lang":translated_code,"show_billed_characters":true})),
                Protocol::Libretranslate => assert_eq!(body, json!({"q":excerpt,"source":"en","target":translated_code,"format":"text","api_key":"dummy-fixture"})),
                Protocol::Anthropic | Protocol::QwenMt => unreachable!(),
            }
            let test = settings.request(&base, "test", "The sky is blue.", auth, Some(&secret)).unwrap();
            let test_body: Value = serde_json::from_slice(&test.body.unwrap()).unwrap();
            assert_eq!(test_body["source"].as_str(), (protocol == Protocol::Libretranslate).then_some("auto"));
            assert!(test_body["source_lang"].is_null() && !test.url.query_pairs().any(|(key, _)| key == "from"));
        }
    }

    #[test]
    fn machine_response_preserves_plain_text_and_masks_auth_quota_and_length_errors() {
        let translated = "### 左栏 [12] $x<y$\n| 第一列 | 第二列 |\n\n第二栏 <b>文字</b>";
        for (protocol, body, quota, status_body) in [
            (Protocol::GoogleCloud, json!({"data":{"translations":[{"translatedText":translated,"detectedSourceLanguage":"en"}]}}),
                403, json!({"error":{"errors":[{"reason":"dailyLimitExceeded"}],"message":"echo-secret"}})),
            (Protocol::Azure, json!([{"translations":[{"text":translated,"to":"zh-Hans"}],"detectedLanguage":{"language":"en","score":0.9}}]),
                429, json!({"error":{"message":"echo-secret"}})),
            (Protocol::Deepl, json!({"translations":[{"text":translated,"detected_source_language":"en","billed_characters":34}]}),
                456, json!({"message":"echo-secret"})),
            (Protocol::Libretranslate, json!({"translatedText":translated,"detectedLanguage":{"language":"en"}}),
                429, json!({"error":"echo-secret"})),
        ] {
            let (text, detected, billed) = machine_response(protocol, response(200, body)).unwrap();
            assert_eq!(text, translated);
            assert_eq!(detected.as_deref(), Some("en"));
            assert_eq!(billed, (protocol == Protocol::Deepl).then_some(34));
            for status in [401, 403, 413] {
                let error = check_status(protocol, &response(status, json!({"error":"echo-secret"}))).unwrap_err();
                assert!(error.contains(&status.to_string()) && !error.contains("echo-secret"));
            }
            let error = check_status(protocol, &response(quota, status_body)).unwrap_err();
            assert!(error.contains("额度") || error.contains("配额"));
            assert!(!error.contains("echo-secret"));
            assert!(machine_response(protocol, response(200, json!({"error":"echo-secret"}))).is_err());
        }
    }

    #[test]
    fn route_language_and_length_validation_fail_before_a_request_is_sent() {
        for (protocol, address) in [
            (Protocol::GoogleCloud, "https://translation.googleapis.com.example.org"),
            (Protocol::Azure, "https://resource.cognitiveservices.azure.com.example.org"),
            (Protocol::Deepl, "https://api.deepl.com/v2/translate"),
            (Protocol::Libretranslate, "http://domain.example/"),
            (Protocol::Anthropic, "https://api.anthropic.com:8443/"),
        ] { assert!(protocol.normalize_base(address).is_err()); }
        let mut google = settings(Protocol::GoogleCloud);
        let base = google.protocol.normalize_base("https://translation.googleapis.com").unwrap();
        let long = "\u{1}a".repeat(19_000);
        assert!(google.request(&base, "translate", &long, "google-key", None).is_err());
        google.target_language = "??".into();
        assert!(google.validate().is_err());
        let mut azure = settings(Protocol::Azure);
        azure.region = "eastasia\r\nFake: injected".into();
        assert!(azure.validate().is_err());
        assert!(language_code(Protocol::GoogleCloud, "简体中文", true).is_ok_and(|value| value == "zh-CN"));
        assert!(language_code(Protocol::Azure, "简体中文", true).is_ok_and(|value| value == "zh-Hans"));
        assert!(language_code(Protocol::Deepl, "简体中文", true).is_ok_and(|value| value == "ZH-HANS"));
        assert!(language_code(Protocol::Libretranslate, "简体中文", true).is_ok_and(|value| value == "zh"));
        let mut libre = settings(Protocol::Libretranslate);
        let available = languages(response(200, json!([
            {"code":"en","name":"English","targets":["zt"]}, {"code":"zt","name":"Chinese (traditional)","targets":["en"]},
            {"code":"fr","name":"French","targets":["en"]}
        ]))).unwrap();
        libre.validate_libre_pair(&available, false).unwrap();
        libre.source_language = "fr".into();
        assert!(libre.validate_libre_pair(&available, false).is_err());
        libre.validate_libre_pair(&available, true).unwrap();
        libre.target_language = "zh-Hans".into();
        assert!(libre.validate_libre_pair(&available, true).is_err());
    }

    #[test]
    fn anthropic_returns_only_complete_text_blocks_and_reported_usage() {
        let body = json!({"model":"claude-fixture","stop_reason":"end_turn","usage":{"input_tokens":7,"output_tokens":5},"content":[
            {"type":"thinking","thinking":"not translated"}, {"type":"text","text":"译文 $x$"}, {"type":"text","text":"\n第二段"}
        ]});
        let (text, model, usage) = anthropic_response(response(200, body.clone())).unwrap();
        assert_eq!(text, "译文 $x$\n第二段");
        assert_eq!(model, "claude-fixture");
        assert_eq!(usage.unwrap(), json!({"prompt_tokens":7,"completion_tokens":5,"total_tokens":12}));
        for reason in ["max_tokens", "refusal", "tool_use", "pause_turn"] {
            let mut broken = body.clone();
            broken["stop_reason"] = json!(reason);
            assert!(anthropic_response(response(200, broken)).is_err());
        }
        for status in [401,403,429,529] {
            let error = anthropic_response(response(status, json!({"error":{"message":"echo-secret"}}))).unwrap_err();
            assert!(error.contains(&status.to_string()) && !error.contains("echo-secret"));
        }
    }
}
