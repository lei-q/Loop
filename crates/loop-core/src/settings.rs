//! `~/.loop/settings.json`: everything configured on this computer — which model does what
//! (provider, protocol, key, model, price, JSON mode), the cloud-phone AK/SK and where adb is.
//! Read by the app, `loopd` and the model process (`LOOP_SETTINGS` points it at the file).
//! Replaces the old `.env`; the first load imports an existing `.env` once.
//!
//! The file holds API keys, so it is written with mode 0600 in a 0700 directory.

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Capabilities shown in 设置 → 用哪个模型 (id, label, what it is used for, needs images).
pub const CAPS: [(&str, &str, &str, bool); 9] = [
    (
        "locate",
        "看屏幕",
        "脚本找不到按钮时，看截图找位置；要能看图的模型",
        true,
    ),
    ("reply", "写回复", "回评论、判断哪些评论要你来回", false),
    ("caption", "写文案", "发布笔记的标题和正文", false),
    (
        "chat",
        "对话与规划",
        "在「对话」里回答你、帮你交代事情",
        false,
    ),
    (
        "phone",
        "手机操作",
        "理解手机页面、选择操作和核对结果",
        true,
    ),
    (
        "computer",
        "电脑任务",
        "让 Codex 在限定的电脑工作区里处理文件、脚本和资料",
        false,
    ),
    (
        "sma_text",
        "SMA 文本与分析",
        "SMA 脚本的文案、关键词、回复判断、GEO 和舆情分析",
        false,
    ),
    (
        "sma_vision",
        "SMA 视觉识别",
        "SMA 脚本的语义定位、截图解析、自愈和图文分析",
        true,
    ),
    (
        "sma_image",
        "SMA 图片生成",
        "SMA 脚本生成评论配图和表情包，需要 Images 兼容接口",
        false,
    ),
];

/// CNY per million tokens.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Price {
    pub input: f64,
    pub cached_input: f64,
    pub output: f64,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Provider {
    /// Shown name ("通义千问", "我的中转"…).
    pub name: String,
    pub base_url: String,
    pub api_key: String,
    /// "bearer" = send the key as `Authorization: Bearer` on the Anthropic protocol
    /// (relays that want ANTHROPIC_AUTH_TOKEN); default is `x-api-key`.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub auth: String,
    /// Id in the built-in catalog, if it is one.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub builtin: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Route {
    pub provider: String,
    pub model: String,
    /// "openai" | "anthropic"
    pub protocol: String,
    /// "object" (default) | "schema" (json_schema, steadier where supported) | "none"
    pub json: String,
    pub price: Price,
    /// 自定义网关的上下文窗口（token）；未设时由模型进程查目录。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u32>,
    /// What Loop learned about this model's 思考 by asking it: "" (nothing yet) | "yes" | "no" |
    /// "always" (thinks unasked). Written by the 对话; gone when the model is changed.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub thinking: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Vmaos {
    pub access_key: String,
    pub secret_key: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub base_url: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Adb {
    /// adb chosen by the user or installed by Loop; empty = look in the usual places.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub path: String,
    /// The user closed the「安装 adb」dialog: don't open it by itself again (设置 still can).
    pub dismissed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub version: u32,
    pub providers: BTreeMap<String, Provider>,
    /// Capability → route.
    pub models: BTreeMap<String, Route>,
    pub vmaos: Vmaos,
    pub adb: Adb,
    /// USD → CNY for prices listed in dollars (Loop 官方, OpenAI…), used only to estimate spend
    /// in yuan. Internal: no page shows or edits it.
    pub usd_cny: f64,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            version: 1,
            providers: BTreeMap::new(),
            models: BTreeMap::new(),
            vmaos: Vmaos::default(),
            adb: Adb::default(),
            usd_cny: 7.2,
            extra: Map::new(),
        }
    }
}

// ---- built-in providers ----

pub struct Builtin {
    pub id: &'static str,
    pub name: &'static str,
    pub base_url: &'static str,
    /// Protocol of its chat API (Loop 官方 serves both; each model says which).
    pub protocol: &'static str,
    pub json: &'static str,
    /// Public model list with protocol and prices (no key needed), if any.
    pub models_url: &'static str,
    /// Where to get a key.
    pub key_url: &'static str,
    pub note: &'static str,
}

pub const LOCAL_MODEL_ID: &str = "loop_local_llamacpp";
pub const LOCAL_MODEL_URL: &str = "http://127.0.0.1:8080/v1";

pub const BUILTINS: &[Builtin] = &[
    Builtin {
        id: "loop",
        name: "Loop 官方",
        base_url: "https://api.callfansai.com/v1",
        protocol: "openai",
        json: "object",
        models_url: LOOP_CATALOG,
        key_url: "https://api.callfansai.com",
        note: "一个 Key 用 Claude、GPT、Gemini、DeepSeek、GLM 等，价格自动填好",
    },
    Builtin {
        id: LOCAL_MODEL_ID,
        name: "llama.cpp（本机）",
        base_url: LOCAL_MODEL_URL,
        protocol: "openai",
        json: "object",
        models_url: "",
        key_url: "",
        note: "连接本机 llama-server（127.0.0.1:8080），可使用本机 GPU。服务未启用认证时可留空密钥。电脑任务需要支持 Responses API 和工具调用。",
    },
    Builtin {
        id: "anthropic",
        name: "Claude",
        base_url: "https://api.anthropic.com/v1",
        protocol: "anthropic",
        json: "object",
        models_url: "",
        key_url: "https://console.anthropic.com/settings/keys",
        note: "Anthropic 官方",
    },
    Builtin {
        id: "openai",
        name: "OpenAI",
        base_url: "https://api.openai.com/v1",
        protocol: "openai",
        json: "schema",
        models_url: "",
        key_url: "https://platform.openai.com/api-keys",
        note: "支持 json_schema",
    },
    Builtin {
        id: "gemini",
        name: "Gemini",
        base_url: "https://generativelanguage.googleapis.com/v1beta/openai",
        protocol: "openai",
        json: "object",
        models_url: "",
        key_url: "https://aistudio.google.com/apikey",
        note: "Google 的 OpenAI 兼容接口",
    },
    Builtin {
        id: "deepseek",
        name: "DeepSeek",
        base_url: "https://api.deepseek.com/v1",
        protocol: "openai",
        json: "object",
        models_url: "",
        key_url: "https://platform.deepseek.com/api_keys",
        note: "",
    },
    Builtin {
        id: "qwen",
        name: "通义千问",
        base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        protocol: "openai",
        json: "object",
        models_url: "",
        key_url: "https://bailian.console.aliyun.com/?apiKey=1",
        note: "阿里云百炼；看屏幕可用 qwen-vl 系列",
    },
    Builtin {
        id: "zhipu",
        name: "智谱",
        base_url: "https://open.bigmodel.cn/api/paas/v4",
        protocol: "openai",
        json: "object",
        models_url: "",
        key_url: "https://open.bigmodel.cn/usercenter/apikeys",
        note: "GLM 系列",
    },
    Builtin {
        id: "ark",
        name: "火山方舟（豆包 / Seed）",
        base_url: "https://ark.cn-beijing.volces.com/api/v3",
        protocol: "openai",
        json: "object",
        models_url: "",
        key_url: "https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey",
        note: "字节的豆包、Seed 系列；模型名可填接入点 ID",
    },
    Builtin {
        id: "moonshot",
        name: "Kimi",
        base_url: "https://api.moonshot.cn/v1",
        protocol: "openai",
        json: "object",
        models_url: "",
        key_url: "https://platform.moonshot.cn/console/api-keys",
        note: "月之暗面",
    },
];

/// The platform's model catalog for Loop 官方: list prices (USD / 1M tokens), the credits per
/// USD it charges at, and each model's platform discount (`discount_ratio`, set in the staff
/// console's 模型折扣与价目). The gateway's own `/models` has the same list prices but no
/// discount, so prices from it would read 10–80 % above what is actually charged.
pub const LOOP_CATALOG: &str = "https://account.callfansai.com/api/v1/public/models";

pub fn builtin(id: &str) -> Option<&'static Builtin> {
    BUILTINS.iter().find(|b| b.id == id)
}

/// Reference prices (CNY / 1M tokens: input, cached input, output) for models whose provider
/// doesn't publish prices through its API. Only a starting point — the user can edit them.
/// The Loop 官方 ones are what the platform charges (list × 7.2 × platform discount, catalog of
/// 2026-11-24); saved Loop 官方 routes are kept in line with the live catalog at start.
pub const REF_PRICES: &[(&str, f64, f64, f64)] = &[
    ("qwen-vl-max", 3.0, 0.6, 9.0),
    ("qwen-vl-plus", 1.5, 0.3, 4.5),
    ("deepseek-chat", 2.0, 0.5, 8.0),
    ("claude-haiku-5-5", 0.648, 0.0648, 3.24),
    ("claude-sonnet-5-5", 12.96, 0.648, 64.8),
    ("claude-opus-5-5", 25.92, 1.296, 129.6),
    ("deepseek-v4.1-flash-1017", 1.296, 0.0259, 5.184),
];

pub fn ref_price(model: &str) -> Option<Price> {
    REF_PRICES
        .iter()
        .find(|(m, ..)| *m == model)
        .map(|&(_, input, cached_input, output)| Price {
            input,
            cached_input,
            output,
        })
}

/// What a fresh install uses: everything through Loop 官方, so one key is enough.
const DEFAULT_ROUTES: [(&str, &str, &str); 5] = [
    ("reply", "deepseek-v4.1-flash-1017", "openai"),
    ("caption", "claude-sonnet-5-5", "anthropic"),
    ("chat", "claude-sonnet-5-5", "anthropic"),
    ("phone", "claude-opus-5-5", "anthropic"),
    ("computer", "gpt-6-astra", "openai"),
];

pub fn provider_from_builtin(b: &Builtin) -> Provider {
    Provider {
        name: b.name.into(),
        base_url: b.base_url.into(),
        builtin: b.id.into(),
        ..Default::default()
    }
}

impl Settings {
    /// Fill capabilities that have no route yet with the defaults (and their provider).
    pub fn fill_defaults(&mut self) {
        // 原先的托管模型只在它确实是当前执行来源时优先。文件路由不导入密钥。
        let old = self.models.remove("explore");
        if !self.models.contains_key("phone") {
            let managed = self.extra.get("phoneEngineManagedModel").filter(|_| {
                self.extra
                    .get("experimentalPhoneEngine")
                    .and_then(Value::as_bool)
                    == Some(true)
            });
            let route = managed
                .and_then(|m| {
                    Some(Route {
                        provider: m["providerId"].as_str()?.into(),
                        model: m["model"].as_str()?.into(),
                        protocol: "openai".into(),
                        json: "object".into(),
                        ..Default::default()
                    })
                })
                .or(old);
            if let Some(r) = route {
                self.models.insert("phone".into(), r);
            }
        }
        // 已启用的旧托管路由迁入统一授权；之后关闭新引擎也不能扩大截图权限。
        if self
            .extra
            .get("experimentalPhoneEngine")
            .and_then(Value::as_bool)
            == Some(true)
            && !self.extra.contains_key("phoneEngineConsent")
            && let Some(mut consent) = self.extra.remove("phoneEngineManagedModel")
        {
            if let Some(fields) = consent.as_object_mut() {
                fields.insert("protocol".into(), Value::String("openai".into()));
            }
            self.extra.insert("phoneEngineConsent".into(), consent);
        }
        for (cap, model, protocol) in DEFAULT_ROUTES {
            if self.models.contains_key(cap) {
                continue;
            }
            self.providers
                .entry("loop".into())
                .or_insert_with(|| provider_from_builtin(builtin("loop").unwrap()));
            self.models.insert(
                cap.into(),
                Route {
                    provider: "loop".into(),
                    model: model.into(),
                    protocol: protocol.into(),
                    json: "object".into(),
                    price: ref_price(model).unwrap_or_default(),
                    context_window: None,
                    thinking: String::new(),
                },
            );
        }
        // SMA 的三类 AI 能力默认沿用现有能力，写入独立副本后即可单独切换。
        // 生图没有安全的通用默认模型，保持未配置，脚本会退回纯文字。
        if !self.models.contains_key("sma_text") {
            if let Some(route) = self.models.get("reply").cloned() {
                self.models.insert("sma_text".into(), route);
            }
        }
        if !self.models.contains_key("sma_vision") {
            if let Some(route) = self.route("locate").cloned() {
                self.models.insert("sma_vision".into(), route);
            }
        }
        if self.usd_cny <= 0.0 {
            self.usd_cny = 7.2;
        }
    }

    /// 定位默认跟随手机模型，旧的显式配置作为覆盖保留。
    pub fn route(&self, cap: &str) -> Option<&Route> {
        self.models.get(cap).or_else(|| match cap {
            "locate" | "explore" => self.models.get("phone"),
            "sma_text" => self.models.get("reply"),
            "sma_vision" => self
                .models
                .get("locate")
                .or_else(|| self.models.get("phone")),
            _ => None,
        })
    }

    /// A route is usable when its provider has a key and an address.
    pub fn configured(&self, cap: &str) -> bool {
        let Some(r) = self.route(cap) else {
            return false;
        };
        let Some(p) = self.providers.get(&r.provider) else {
            return false;
        };
        if r.provider == LOCAL_MODEL_ID {
            return p.base_url.trim_end_matches('/') == LOCAL_MODEL_URL
                && r.protocol == "openai"
                && !r.model.trim().is_empty();
        }
        !p.api_key.is_empty()
            && !r.model.is_empty()
            && (!p.base_url.is_empty() || r.protocol == "anthropic")
    }

    /// Global web gate for per-account background research. Each plan also requires explicit opt-in.
    /// (`webResearch` in `settings.json`). On unless switched off: a missing key, or anything but a plain `false`, leaves it on.
    pub fn web_research(&self) -> bool {
        self.extra
            .get("webResearch")
            .and_then(Value::as_bool)
            .unwrap_or(true)
    }
}

// ---- file ----

/// `$LOOP_SETTINGS`, else `~/.loop/settings.json`.
pub fn path() -> PathBuf {
    if let Some(p) = std::env::var_os("LOOP_SETTINGS") {
        return PathBuf::from(p);
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_default();
    home.join(".loop").join("settings.json")
}

/// Remember what the 对话 learned about a model's 思考 (`cap`'s route), if that route is still the
/// model that answered. True when something changed (and the file should be saved).
pub fn learn_thinking(s: &mut Settings, cap: &str, model: &str, learned: &str) -> bool {
    if !matches!(learned, "yes" | "no" | "always") {
        return false;
    }
    match s.models.get_mut(cap) {
        Some(r) if r.model == model && r.thinking != learned => {
            r.thinking = learned.to_string();
            true
        }
        _ => false,
    }
}

pub fn load(p: &Path) -> Result<Settings> {
    let text = std::fs::read_to_string(p).with_context(|| format!("read {}", p.display()))?;
    let mut s: Settings = serde_json::from_str(&text)
        .with_context(|| format!("{} is not valid settings JSON", p.display()))?;
    s.fill_defaults();
    Ok(s)
}

/// `web_research` as the file says now, so that a switch takes effect on the next task. On when the file cannot be read.
pub fn web_research_on() -> bool {
    load(&path()).map(|s| s.web_research()).unwrap_or(true)
}

/// Write atomically (temp file + rename), readable only by this user.
pub fn save(p: &Path, s: &Settings) -> Result<()> {
    let dir = p.parent().context("settings path has no directory")?;
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    let tmp = dir.join(format!(".settings.{}.tmp", std::process::id()));
    {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts
            .open(&tmp)
            .with_context(|| format!("write {}", tmp.display()))?;
        f.write_all(serde_json::to_string_pretty(s)?.as_bytes())?;
        f.write_all(b"\n")?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, p).with_context(|| format!("write {}", p.display()))?;
    Ok(())
}

/// Load the file; if there is none yet, import the old `.env` files (later ones win), fill the
/// defaults and write it. `.env` is not read again after that.
pub fn load_or_migrate(p: &Path, env_files: &[PathBuf]) -> Result<Settings> {
    if p.is_file() {
        let text = std::fs::read_to_string(p).with_context(|| format!("read {}", p.display()))?;
        let raw: Settings = serde_json::from_str(&text)
            .with_context(|| format!("{} is not valid settings JSON", p.display()))?;
        let mut s = raw.clone();
        s.fill_defaults();
        // The model process reads this file and has no defaults of its own that match ours:
        // write the routes we filled in, so 设置 and the model process use the same models.
        if serde_json::to_value(&raw)? != serde_json::to_value(&s)? {
            save(p, &s)?;
        }
        return Ok(s);
    }
    let mut env: Vec<(String, String)> = vec![];
    for f in env_files {
        let found = read_env_file(f);
        if !found.is_empty() {
            log::info!("importing {} settings from {}", found.len(), f.display());
        }
        env.extend(found);
    }
    let mut s = from_env(&env);
    s.fill_defaults();
    save(p, &s)?;
    Ok(s)
}

/// `KEY=value` lines (comments and blank lines skipped; quotes trimmed).
pub fn read_env_file(p: &Path) -> Vec<(String, String)> {
    std::fs::read_to_string(p)
        .unwrap_or_default()
        .lines()
        .filter_map(|l| {
            let l = l.trim();
            if l.is_empty() || l.starts_with('#') {
                return None;
            }
            let (k, v) = l.split_once('=')?;
            let v = v
                .split(" #")
                .next()
                .unwrap_or(v)
                .trim()
                .trim_matches('"')
                .trim_matches('\'');
            Some((k.trim().to_string(), v.to_string()))
        })
        .collect()
}

fn env_key(s: &str) -> String {
    s.to_uppercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect()
}

/// The old `.env` variables (LOOP_MODEL_<CAP>, LOOP_PROVIDER/KEY/PROTOCOL/JSON_<NAME>,
/// LOOP_PRICE_<MODEL>, ANTHROPIC_*, LOOP_VMAOS_*) as settings.
pub fn from_env(env: &[(String, String)]) -> Settings {
    let get = |k: &str| {
        env.iter()
            .rev()
            .find(|(n, _)| n == k)
            .map(|(_, v)| v.clone())
            .filter(|v| !v.is_empty())
    };
    let mut s = Settings::default();
    // Providers named by any LOOP_<KIND>_<NAME> variable.
    let mut names: Vec<String> = vec![];
    for (k, _) in env {
        for pre in [
            "LOOP_KEY_",
            "LOOP_PROVIDER_",
            "LOOP_PROTOCOL_",
            "LOOP_JSON_",
        ] {
            if let Some(n) = k.strip_prefix(pre) {
                let n = n.to_lowercase();
                if !names.contains(&n) {
                    names.push(n);
                }
            }
        }
    }
    for n in &names {
        let up = env_key(n);
        let b = builtin(n);
        s.providers.insert(
            n.clone(),
            Provider {
                name: b.map(|b| b.name.to_string()).unwrap_or_else(|| n.clone()),
                base_url: get(&format!("LOOP_PROVIDER_{up}"))
                    .or_else(|| b.map(|b| b.base_url.to_string()))
                    .unwrap_or_default(),
                api_key: get(&format!("LOOP_KEY_{up}")).unwrap_or_default(),
                builtin: b.map(|b| b.id.to_string()).unwrap_or_default(),
                ..Default::default()
            },
        );
    }
    let anth_key = get("ANTHROPIC_API_KEY");
    let anth_token = get("ANTHROPIC_AUTH_TOKEN");
    if anth_key.is_some() || anth_token.is_some() {
        s.providers.insert(
            "anthropic".into(),
            Provider {
                name: "Claude".into(),
                base_url: get("ANTHROPIC_BASE_URL")
                    .unwrap_or_else(|| builtin("anthropic").unwrap().base_url.into()),
                api_key: anth_key.clone().or(anth_token.clone()).unwrap_or_default(),
                auth: if anth_key.is_none() {
                    "bearer".into()
                } else {
                    String::new()
                },
                builtin: "anthropic".into(),
                ..Default::default()
            },
        );
    }
    for cap in [
        "locate",
        "extract",
        "reply",
        "classify_sensitive",
        "caption",
        "summary",
        "chat",
        "explore",
        "phone",
    ] {
        let Some(spec) = get(&format!("LOOP_MODEL_{}", env_key(cap))) else {
            continue;
        };
        let Some((provider, model)) = spec.split_once(':') else {
            continue;
        };
        let up = env_key(provider);
        let protocol = if provider == "anthropic"
            || get(&format!("LOOP_PROTOCOL_{up}")).as_deref() == Some("anthropic")
        {
            "anthropic"
        } else {
            "openai"
        };
        let json = match get(&format!("LOOP_JSON_{up}")).as_deref() {
            Some("schema") => "schema",
            Some("none") => "none",
            _ => "object",
        };
        let price = get(&format!("LOOP_PRICE_{}", env_key(model)))
            .and_then(|v| {
                let n: Vec<f64> = v.split(',').filter_map(|x| x.trim().parse().ok()).collect();
                (n.len() == 3).then(|| Price {
                    input: n[0],
                    cached_input: n[1],
                    output: n[2],
                })
            })
            .or_else(|| ref_price(model))
            .unwrap_or_default();
        if !s.providers.contains_key(provider) {
            let b = builtin(provider);
            s.providers.insert(
                provider.into(),
                Provider {
                    name: b.map(|b| b.name.into()).unwrap_or_else(|| provider.into()),
                    base_url: b.map(|b| b.base_url.into()).unwrap_or_default(),
                    builtin: b.map(|b| b.id.into()).unwrap_or_default(),
                    ..Default::default()
                },
            );
        }
        s.models.insert(
            cap.into(),
            Route {
                provider: provider.into(),
                model: model.into(),
                protocol: protocol.into(),
                json: json.into(),
                price,
                context_window: None,
                thinking: String::new(),
            },
        );
    }
    if let (Some(ak), Some(sk)) = (get("LOOP_VMAOS_AK"), get("LOOP_VMAOS_SK")) {
        s.vmaos = Vmaos {
            access_key: ak,
            secret_key: sk,
            base_url: get("LOOP_VMAOS_URL").unwrap_or_default(),
        };
    }
    s
}

/// `sk-…x9f` — enough to recognise a key, never the key.
pub fn mask(key: &str) -> String {
    let k: Vec<char> = key.chars().collect();
    if k.len() <= 8 {
        return if k.is_empty() {
            String::new()
        } else {
            "••••".into()
        };
    }
    format!(
        "{}…{}",
        k[..3].iter().collect::<String>(),
        k[k.len() - 3..].iter().collect::<String>()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kv(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(a, b)| (a.to_string(), b.to_string()))
            .collect()
    }

    #[test]
    fn local_inference_is_bound_to_the_loopback_server() {
        let mut s = Settings::default();
        let provider = provider_from_builtin(builtin(LOCAL_MODEL_ID).unwrap());
        s.providers.insert(LOCAL_MODEL_ID.into(), provider);
        for cap in ["chat", "computer", "phone"] {
            s.models.insert(
                cap.into(),
                Route {
                    provider: LOCAL_MODEL_ID.into(),
                    model: "local".into(),
                    protocol: "openai".into(),
                    ..Default::default()
                },
            );
            assert!(s.configured(cap));
        }
        s.providers.get_mut(LOCAL_MODEL_ID).unwrap().base_url = "https://example.org/v1".into();
        assert!(!s.configured("chat"));
    }

    #[test]
    fn imports_the_old_env() {
        let env = kv(&[
            ("LOOP_MODEL_LOCATE", "myco:uhub-optic-plus"),
            ("LOOP_PROVIDER_MYCO", "https://relay.example.com/v1"),
            ("LOOP_KEY_MYCO", "sk-secret-123456"),
            ("LOOP_JSON_MYCO", "none"),
            ("LOOP_PROTOCOL_MYCO", "openai"),
            ("LOOP_PRICE_UHUB_OPTIC_PLUS", "1,0.1,4"),
            ("LOOP_MODEL_REPLY", "myco:uhub-muse-lite"),
            ("LOOP_VMAOS_AK", "ak1"),
            ("LOOP_VMAOS_SK", "sk1"),
            ("LOOP_GITEE_TOKEN", "not-ours"),
        ]);
        let mut s = from_env(&env);
        s.fill_defaults();
        let p = &s.providers["myco"];
        assert_eq!(
            (p.base_url.as_str(), p.api_key.as_str()),
            ("https://relay.example.com/v1", "sk-secret-123456")
        );
        let l = &s.models["locate"];
        assert_eq!(
            (
                l.provider.as_str(),
                l.model.as_str(),
                l.json.as_str(),
                l.protocol.as_str()
            ),
            ("myco", "uhub-optic-plus", "none", "openai")
        );
        assert_eq!(
            l.price,
            Price {
                input: 1.0,
                cached_input: 0.1,
                output: 4.0
            }
        );
        assert_eq!(s.models["reply"].model, "uhub-muse-lite");
        // Not in .env → default through Loop 官方.
        assert_eq!(s.models["chat"].provider, "loop");
        assert!(s.configured("locate") && !s.configured("chat"));
        assert_eq!(s.vmaos.access_key, "ak1");
        assert!(!serde_json::to_string(&s).unwrap().contains("not-ours"));
    }

    #[test]
    fn anthropic_token_and_roundtrip() {
        let s = from_env(&kv(&[
            ("ANTHROPIC_AUTH_TOKEN", "tok"),
            ("ANTHROPIC_BASE_URL", "https://relay"),
            ("LOOP_MODEL_CAPTION", "anthropic:claude-sonnet-5-5"),
        ]));
        assert_eq!(s.providers["anthropic"].auth, "bearer");
        assert_eq!(s.models["caption"].protocol, "anthropic");
        let dir = std::env::temp_dir().join(format!(
            "loop-settings-{}-{}",
            std::process::id(),
            rand::random::<u32>()
        ));
        let p = dir.join("settings.json");
        let mut s2 = s.clone();
        s2.extra.insert("future".into(), Value::from(1));
        save(&p, &s2).unwrap();
        let back = load(&p).unwrap();
        assert_eq!(back.providers["anthropic"].api_key, "tok");
        assert_eq!(back.extra.get("future"), Some(&Value::from(1)));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&p).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        // An existing file is not replaced by the .env import.
        let again = load_or_migrate(&p, &[]).unwrap();
        assert_eq!(again.providers["anthropic"].api_key, "tok");
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn web_research_is_on_unless_switched_off_and_survives_the_file() {
        let mut s = Settings::default();
        assert!(s.web_research());
        s.extra.insert("webResearch".into(), Value::Bool(false));
        assert!(!s.web_research());
        s.extra.insert("webResearch".into(), Value::from("off"));
        assert!(s.web_research(), "only a plain false switches it off");
        s.extra.insert("webResearch".into(), Value::Bool(false));
        let dir = std::env::temp_dir().join(format!(
            "loop-settings-web-{}-{}",
            std::process::id(),
            rand::random::<u32>()
        ));
        let p = dir.join("settings.json");
        save(&p, &s).unwrap();
        assert!(
            !load(&p).unwrap().web_research(),
            "kept across a save and a load"
        );
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn phone_route_migrates_once_and_locate_follows_unless_overridden() {
        let mut s: Settings = serde_json::from_str(
            r#"{"models":{"explore":{"provider":"custom","model":"old","protocol":"openai"}}}"#,
        )
        .unwrap();
        s.fill_defaults();
        assert_eq!(s.models["phone"].model, "old");
        assert!(!s.models.contains_key("explore"));
        assert_eq!(s.route("locate"), s.route("phone"));
        s.models.insert(
            "locate".into(),
            Route {
                model: "alternate".into(),
                ..Default::default()
            },
        );
        s.fill_defaults();
        assert_eq!(s.route("locate").unwrap().model, "alternate");
    }

    #[test]
    fn sma_ai_routes_are_independent_defaults() {
        let mut s = Settings::default();
        s.fill_defaults();
        assert_eq!(
            s.route("sma_text").unwrap().model,
            s.route("reply").unwrap().model
        );
        assert_eq!(
            s.route("sma_vision").unwrap().model,
            s.route("locate").unwrap().model
        );
        let phone_model = s.route("phone").unwrap().model.clone();
        s.models.get_mut("sma_vision").unwrap().model = "vision-special".into();
        assert_eq!(s.route("phone").unwrap().model, phone_model);
        assert!(CAPS.iter().any(|(id, ..)| *id == "sma_text"));
        assert!(CAPS.iter().any(|(id, ..)| *id == "sma_vision"));
        assert!(CAPS.iter().any(|(id, ..)| *id == "sma_image"));
    }

    #[test]
    fn missing_routes_are_written_back_for_the_model_process() {
        let dir = std::env::temp_dir().join(format!(
            "loop-settings-fill-{}-{}",
            std::process::id(),
            rand::random::<u32>()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("settings.json");
        std::fs::write(
            &p,
            r#"{"models":{"reply":{"provider":"deepseek","model":"deepseek-chat","contextWindow":64000}}}"#,
        )
        .unwrap();
        let s = load_or_migrate(&p, &[]).unwrap();
        assert_eq!(s.route("locate").unwrap().provider, "loop");
        // 不把跟随的定位写成独立覆盖。
        let raw: Value = serde_json::from_str(&std::fs::read_to_string(&p).unwrap()).unwrap();
        assert_eq!(raw["models"]["phone"]["provider"], "loop");
        assert!(raw["models"].get("locate").is_none());
        assert_eq!(raw["models"]["reply"]["provider"], "deepseek");
        assert_eq!(raw["models"]["reply"]["contextWindow"], 64_000);
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn mask_never_shows_the_key() {
        assert_eq!(mask("sk-abcdefghijkl"), "sk-…jkl");
        assert_eq!(mask("short"), "••••");
        assert_eq!(mask(""), "");
    }

    #[test]
    fn what_was_learned_about_thinking_stays_with_that_model() {
        // A settings file from before (no `thinking`) reads, and writes back without it.
        let old = r#"{"version":1,"providers":{},"models":{"chat":{"provider":"loop","model":"deepseek-x","protocol":"openai","json":"object","price":{"input":1,"cachedInput":0,"output":2}}}}"#;
        let mut s: Settings = serde_json::from_str(old).unwrap();
        assert_eq!(s.models["chat"].thinking, "");
        assert!(!serde_json::to_string(&s).unwrap().contains("thinking"));
        // Learned for the model that answered: kept, and saved with the file.
        assert!(learn_thinking(&mut s, "chat", "deepseek-x", "always"));
        assert!(
            !learn_thinking(&mut s, "chat", "deepseek-x", "always"),
            "same again: nothing to save"
        );
        let back: Settings = serde_json::from_str(&serde_json::to_string(&s).unwrap()).unwrap();
        assert_eq!(back.models["chat"].thinking, "always");
        // The model was changed meanwhile, an unknown word, a capability not set: ignored.
        assert!(!learn_thinking(&mut s, "chat", "another-model", "no"));
        assert!(!learn_thinking(&mut s, "chat", "deepseek-x", "maybe"));
        assert!(!learn_thinking(&mut s, "reply", "deepseek-x", "no"));
        assert_eq!(s.models["chat"].thinking, "always");
    }
}
