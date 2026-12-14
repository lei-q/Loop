//! 桌面手机办事的引擎选择；设置界面和任务启动共用同一套校验。

use loop_core::settings::{self, Settings};
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};

const SWITCH: &str = "experimentalPhoneEngine";
const ROUTES: &str = "engineRoutes";
const PICK_ROUTES: &str = "请选择模型路由 JSON 文件";
type Result<T> = std::result::Result<T, String>;

pub(crate) struct EngineConfig {
    pub root: PathBuf,
    pub routes: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct View {
    enabled: bool,
    routes_path: Option<PathBuf>,
    error: Option<String>,
}

fn nonempty(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.trim().is_empty())
}

fn path_value(s: &Settings, key: &str) -> Option<PathBuf> {
    s.extra.get(key).and_then(nonempty).map(PathBuf::from)
}

fn enabled(s: &Settings) -> bool {
    match s.extra.get(SWITCH) {
        Some(value) => value.as_bool() == Some(true),
        None => path_value(s, "engine").is_some() && path_value(s, ROUTES).is_some(),
    }
}

fn has_entry(root: &Path) -> bool {
    root.join("scripts/host/engine-main.ts").is_file()
        || root.join(if cfg!(windows) { "loop-engine.exe" } else { "loop-engine" }).is_file()
}

pub(crate) fn default_root() -> PathBuf {
    let executable_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf));
    if cfg!(debug_assertions) {
        let source = crate::engine::repo_dir().join("engine");
        if source.join("scripts/host/engine-main.ts").is_file() {
            return source;
        }
    }
    executable_dir.unwrap_or_default()
}

pub(crate) fn load(path: &Path) -> Result<Settings> {
    settings::load(path).map_err(|_| "无法读取 Loop 设置，请检查设置文件".into())
}

pub(crate) fn resolve(s: &Settings, default_root: &Path) -> Result<Option<EngineConfig>> {
    if !enabled(s) {
        return Ok(None);
    }
    let path = path_value(s, ROUTES).ok_or(PICK_ROUTES)?;
    if !path.is_file() {
        return Err("找不到模型路由文件，请重新选择".into());
    }
    let bytes = std::fs::read(path).map_err(|_| "无法读取模型路由文件，请重新选择")?;
    let routes: Value = serde_json::from_slice(&bytes).map_err(|_| "模型路由文件不是有效的 JSON")?;
    let consent = &routes["consent"];
    if !consent["screenshots"].is_boolean() || !consent["uiTree"].is_boolean()
        || nonempty(&consent["acknowledgedAt"]).is_none()
    {
        return Err("模型路由需要明确设置截图、界面文字的共享选项和确认日期".into());
    }
    let roles = &routes["roles"];
    let route = roles.get("execution_decision").unwrap_or(&roles["default"]);
    let endpoint = nonempty(&route["endpoint"]).and_then(|name| routes["endpoints"].get(name));
    if nonempty(&route["model"]).is_none() || !endpoint.is_some_and(|endpoint| {
        nonempty(&endpoint["apiKey"]).is_some()
            && nonempty(&endpoint["baseUrl"])
                .and_then(|url| reqwest::Url::parse(url.trim()).ok())
                .is_some_and(|url| matches!(url.scheme(), "http" | "https") && url.has_host())
    }) {
        return Err("模型路由缺少可用的执行模型、服务地址或 API Key".into());
    }
    let root = path_value(s, "engine").unwrap_or_else(|| default_root.to_path_buf());
    let root = root.canonicalize().ok().filter(|root| has_entry(root))
        .ok_or("找不到新手机引擎入口，请检查应用安装或引擎目录")?;
    Ok(Some(EngineConfig { root, routes }))
}

pub(crate) fn view(s: &Settings, default_root: &Path) -> View {
    View {
        enabled: enabled(s),
        routes_path: path_value(s, ROUTES),
        error: resolve(s, default_root).err(),
    }
}

pub(crate) fn save_choice(
    path: &Path, default_root: &Path, enable: bool, routes_path: Option<PathBuf>, acknowledged: bool,
) -> Result<View> {
    let mut s = load(path)?;
    s.extra.insert(SWITCH.into(), Value::Bool(enable));
    if enable {
        if !acknowledged {
            return Err("请先确认模型服务的数据共享说明".into());
        }
        if let Some(path) = routes_path {
            if !path.is_absolute() {
                return Err("请选择模型路由 JSON 文件，或填写绝对路径".into());
            }
            s.extra.insert(ROUTES.into(), serde_json::json!(path));
        }
        resolve(&s, default_root)?;
    }
    settings::save(path, &s).map_err(|_| "无法保存 Loop 设置，请检查文件写入权限")?;
    Ok(view(&s, default_root))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn routes_default_to_legacy_and_preserve_explicit_choices() {
        let mut s = Settings::default();
        let unused = Path::new("unused");
        assert!(resolve(&s, unused).unwrap().is_none());
        s.extra.insert("engine".into(), json!("old-engine"));
        s.extra.insert("engineRoutes".into(), json!("old-routes.json"));
        assert!(enabled(&s));
        s.extra.insert(SWITCH.into(), json!(false));
        assert!(resolve(&s, unused).unwrap().is_none());
        s.extra.insert(SWITCH.into(), json!(true));
        s.extra.remove("engineRoutes");
        assert_eq!(resolve(&s, unused).err().as_deref(), Some("请选择模型路由 JSON 文件"));
    }

    #[test]
    fn saves_only_valid_confirmed_choices_and_keeps_other_settings() {
        use std::fs;
        let dir = std::env::temp_dir().join(loop_core::runlog::new_id("engine-settings"));
        fs::create_dir(&dir).unwrap();
        struct Cleanup(PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
        }
        let _cleanup = Cleanup(dir.clone());
        let path = dir.join("settings.json");
        let routes = dir.join("models.json");
        let scripts = dir.join("scripts/host");
        fs::create_dir_all(&scripts).unwrap();
        fs::write(scripts.join("engine-main.ts"), "").unwrap();
        let original = r#"{"webResearch":false}"#;
        fs::write(&path, original).unwrap();
        fs::write(&routes, "{").unwrap();
        assert!(save_choice(&path, &dir, true, Some(routes.clone()), true).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
        fs::write(&routes, r#"{
            "consent":{"screenshots":false,"uiTree":false,"acknowledgedAt":"2026-12-14"},
            "endpoints":{"fake":{"baseUrl":"https://example.invalid/v1","apiKey":"fixture"}},
            "roles":{"default":{"endpoint":"fake","model":"fixture"}}
        }"#).unwrap();
        assert!(save_choice(&path, &dir, true, Some(routes.clone()), false).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
        assert!(save_choice(&path, &dir, true, Some(routes.clone()), true).unwrap().enabled);
        let s = load(&path).unwrap();
        let config = resolve(&s, &dir).unwrap().unwrap();
        assert_eq!(config.root, dir.canonicalize().unwrap());
        assert_eq!(config.routes["roles"]["default"]["model"], "fixture");
        fs::remove_file(&routes).unwrap();
        assert!(resolve(&s, &dir).is_err());
        let off = save_choice(&path, &dir, false, None, false).unwrap();
        assert!(!off.enabled);
        assert_eq!(off.routes_path.as_deref(), Some(routes.as_path()));
        let s = load(&path).unwrap();
        assert!(resolve(&s, &dir).unwrap().is_none());
        assert!(!s.web_research());
        assert_eq!(path_value(&s, ROUTES), Some(routes));
    }
}
