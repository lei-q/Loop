//! 桌面手机办事的引擎选择；设置界面和任务启动共用同一套校验。

use loop_core::phone_model::{self, ROUTES, SOURCE, SWITCH, path_value, use_file};
pub(crate) use loop_core::phone_model::{enabled, explicitly_disabled};
use loop_core::settings::{self, Settings};
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};

type Result<T> = std::result::Result<T, String>;

pub(crate) struct EngineConfig {
    pub root: PathBuf,
    pub routes: Value,
}

pub(crate) enum RouteChoice {
    File {
        path: PathBuf,
    },
    Settings {
        route: Box<settings::Route>,
        provider: crate::settings_cmds::ProviderInput,
        share_ui_tree: bool,
        screenshots: bool,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct View {
    enabled: bool,
    source: &'static str,
    screenshots: bool,
    routes_path: Option<PathBuf>,
    error: Option<String>,
}

fn has_entry(root: &Path) -> bool {
    root.join("scripts/host/engine-main.ts").is_file()
        || root
            .join(if cfg!(windows) {
                "loop-engine.exe"
            } else {
                "loop-engine"
            })
            .is_file()
}

pub(crate) fn default_root() -> PathBuf {
    let executable_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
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
    let Some(routes) = phone_model::resolve(s)? else {
        return Ok(None);
    };
    let root = local_engine(s, default_root)?;
    Ok(Some(EngineConfig { root, routes }))
}

pub(crate) fn local_engine(s: &Settings, default_root: &Path) -> Result<PathBuf> {
    // 开发版和安装版共用设置。旧配置里写死的 Loop 安装目录代表随应用提供的引擎，
    // 要跟随当前宿主，否则可能握手成功却因 run.start 的字段不同而无法接单。
    let root = path_value(s, "engine")
        .filter(|path| !path.ends_with("Loop.app/Contents/MacOS"))
        .unwrap_or_else(|| default_root.to_path_buf());
    let root = root
        .canonicalize()
        .ok()
        .filter(|root| has_entry(root))
        .ok_or("找不到新手机引擎入口，请检查应用安装或引擎目录")?;
    Ok(root)
}

pub(crate) fn view(s: &Settings, default_root: &Path) -> View {
    let routes_path = path_value(s, ROUTES);
    View {
        enabled: enabled(s),
        source: if use_file(s) { "file" } else { "settings" },
        screenshots: phone_model::screenshots(s),
        routes_path,
        error: resolve(s, default_root).err(),
    }
}

pub(crate) fn save_choice(
    path: &Path,
    default_root: &Path,
    enable: bool,
    routes: Option<RouteChoice>,
    acknowledged: bool,
) -> Result<Settings> {
    let mut s = load(path)?;
    s.extra.insert(SWITCH.into(), Value::Bool(enable));
    if enable {
        if !acknowledged {
            return Err("请先确认模型服务的数据共享说明".into());
        }
        match routes.ok_or("请选择模型或路由文件")? {
            RouteChoice::File { path } => {
                if !path.is_absolute() {
                    return Err("请选择模型路由 JSON 文件，或填写绝对路径".into());
                }
                s.extra.insert(SOURCE.into(), Value::String("file".into()));
                s.extra.insert(ROUTES.into(), serde_json::json!(path));
            }
            RouteChoice::Settings {
                route,
                provider,
                screenshots,
                share_ui_tree,
            } => {
                if !share_ui_tree {
                    return Err("请先确认允许共享界面文字".into());
                }
                crate::settings_cmds::apply_model(&mut s, "phone".into(), *route, provider)?;
                phone_model::select_managed(&mut s, screenshots, chrono::Utc::now().to_rfc3339())?;
            }
        }
        resolve(&s, default_root)?;
    }
    settings::save(path, &s).map_err(|_| "无法保存 Loop 设置，请检查文件写入权限")?;
    Ok(s)
}

#[cfg(test)]
mod tests {
    use super::*;
    use loop_core::phone_model::CONSENT;
    use serde_json::json;

    #[test]
    fn routes_default_to_legacy_and_preserve_explicit_choices() {
        let mut s = Settings::default();
        let unused = Path::new("unused");
        assert!(resolve(&s, unused).unwrap().is_none());
        s.extra.insert("engine".into(), json!("old-engine"));
        s.extra
            .insert("engineRoutes".into(), json!("old-routes.json"));
        assert!(enabled(&s));
        s.extra.insert(SWITCH.into(), json!(false));
        assert!(explicitly_disabled(&s));
        assert!(resolve(&s, unused).unwrap().is_none());
        s.extra.insert(SWITCH.into(), json!(true));
        assert!(!explicitly_disabled(&s));
        s.extra.remove("engineRoutes");
        assert_eq!(
            resolve(&s, unused).err().as_deref(),
            Some("请选择模型路由 JSON 文件")
        );
    }

    use std::fs;
    struct TestDir(PathBuf);
    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn fixture() -> TestDir {
        let dir = TestDir(std::env::temp_dir().join(loop_core::runlog::new_id("engine-settings")));
        let scripts = dir.0.join("scripts/host");
        fs::create_dir_all(&scripts).unwrap();
        fs::write(scripts.join("engine-main.ts"), "").unwrap();
        dir
    }

    #[test]
    fn saved_loop_bundle_follows_current_host_but_custom_engine_stays_pinned() {
        let current = fixture();
        let custom = fixture();
        let installed = custom.0.join("Loop.app/Contents/MacOS");
        fs::create_dir_all(&installed).unwrap();
        fs::write(installed.join("loop-engine"), "").unwrap();
        let path = current.0.join("settings.json");
        let mut s = Settings::default();
        s.extra.insert("engine".into(), json!(installed));
        s.providers.insert(
            "demo".into(),
            settings::Provider {
                base_url: "https://example.invalid/v1".into(),
                api_key: "fixture".into(),
                ..Default::default()
            },
        );
        settings::save(&path, &s).unwrap();
        let mut saved = save_choice(
            &path,
            &current.0,
            true,
            choice("https://example.invalid/v1", true),
            true,
        )
        .unwrap();
        let root = |s: &Settings| resolve(s, &current.0).unwrap().unwrap().root;
        assert_eq!(root(&saved), current.0.canonicalize().unwrap());
        saved.extra.insert("engine".into(), json!(custom.0));
        assert_eq!(root(&saved), custom.0.canonicalize().unwrap());
    }

    #[test]
    fn managed_route_reuses_provider_without_copying_key() {
        let TestDir(ref dir) = fixture();
        let path = dir.join("settings.json");
        fs::write(&path, json!({
            "providers": { "demo": { "baseUrl": "https://example.invalid/v1/", "apiKey": "fixture-first" } },
            "experimentalPhoneEngine": true,
            "engineRoutes": "unused.json",
            "phoneEngineManagedModel": {
                "providerId": "demo", "model": "test-model", "confirmedBaseUrl": "https://example.invalid/v1",
                "screenshots": false, "acknowledgedAt": "2026-12-14"
            }
        }).to_string()).unwrap();
        let mut s = load(&path).unwrap();
        let config = resolve(&s, dir).unwrap().unwrap();
        assert_eq!(config.routes["endpoints"]["main"]["json"], "object");
        assert_eq!(
            config.routes["roles"],
            json!({
                "execution_decision": { "endpoint": "main", "model": "test-model", "vision": false, "maxTokens": 4096 },
                "learning": { "endpoint": "main", "model": "test-model", "vision": false, "maxTokens": 4096 }
            })
        );
        assert_eq!(
            config.routes["endpoints"]["main"]["apiKey"],
            "fixture-first"
        );
        assert_eq!(
            config.routes["endpoints"]["main"]["baseUrl"],
            "https://example.invalid/v1"
        );
        assert_eq!(config.routes["consent"]["uiTree"], true);
        assert_eq!(config.routes["consent"]["screenshots"], false);
        assert!(
            !serde_json::to_string(&view(&s, dir))
                .unwrap()
                .contains("fixture-first")
        );
        s.providers.get_mut("demo").unwrap().api_key = "fixture-next".into();
        assert_eq!(
            resolve(&s, dir).unwrap().unwrap().routes["endpoints"]["main"]["apiKey"],
            "fixture-next"
        );
    }

    fn choice(url: &str, share: bool) -> Option<RouteChoice> {
        Some(RouteChoice::Settings {
            route: Box::new(settings::Route {
                provider: "demo".into(),
                model: " test-model ".into(),
                protocol: "openai".into(),
                json: "object".into(),
                ..Default::default()
            }),
            provider: serde_json::from_value(
                json!({"id":"demo", "name":"Demo", "baseUrl":url, "apiKey":null}),
            )
            .unwrap(),
            screenshots: true,
            share_ui_tree: share,
        })
    }

    #[test]
    fn switching_sources_keeps_the_file_and_never_falls_back_to_it() {
        let TestDir(ref dir) = fixture();
        let path = dir.join("settings.json");
        let file = dir.join("models.json");
        let url = "https://example.invalid/v1";
        let original = json!({
            "consent":{"screenshots":false,"uiTree":true,"acknowledgedAt":"2026-12-14"},
            "endpoints":{"fake":{"baseUrl":url,"apiKey":"fixture"}},
            "roles":{"default":{"endpoint":"fake","model":"from-file"}}
        });
        fs::write(&file, serde_json::to_vec(&original).unwrap()).unwrap();
        let mut s = Settings::default();
        s.fill_defaults();
        s.extra.insert("engine".into(), json!(dir));
        s.extra.insert(ROUTES.into(), json!(file));
        s.extra.insert("harness".into(), json!("ai-sdk"));
        s.providers.insert(
            "demo".into(),
            settings::Provider {
                base_url: url.into(),
                api_key: "fixture-key".into(),
                ..Default::default()
            },
        );
        settings::save(&path, &s).unwrap();
        assert_eq!(view(&s, dir).source, "file");
        assert_eq!(resolve(&s, dir).unwrap().unwrap().routes, original);
        let before = fs::read(&path).unwrap();
        for (routes, ack) in [
            (choice(url, false), true),
            (choice(url, true), false),
            (choice("https://other.invalid/v1", true), true),
            (None, true),
        ] {
            assert!(save_choice(&path, dir, true, routes, ack).is_err());
            assert_eq!(fs::read(&path).unwrap(), before);
        }
        let v = view(
            &save_choice(&path, dir, true, choice(url, true), true).unwrap(),
            dir,
        );
        assert!(v.enabled && v.error.is_none());
        assert_eq!(v.source, "settings");
        assert_eq!(v.routes_path.as_ref(), Some(&file));
        assert!(!serde_json::to_string(&v).unwrap().contains("fixture-key"));
        let mut saved = load(&path).unwrap();
        assert_eq!(saved.extra["harness"], "ai-sdk");
        for cap in ["chat", "reply", "caption"] {
            assert_eq!(saved.models[cap], s.models[cap]);
        }
        assert!(
            !serde_json::to_string(&saved.extra[CONSENT])
                .unwrap()
                .contains("fixture-key")
        );
        let config = resolve(&saved, dir).unwrap().unwrap();
        assert_eq!(config.routes["consent"]["screenshots"], true);
        assert_eq!(config.routes["roles"]["execution_decision"]["vision"], true);
        assert_eq!(
            config.routes["roles"]["execution_decision"]["model"],
            "test-model"
        );
        assert!(
            config.routes["consent"]["acknowledgedAt"]
                .as_str()
                .is_some_and(|s| !s.trim().is_empty())
        );
        saved.providers.get_mut("demo").unwrap().base_url = "https://other.invalid/v1".into();
        assert!(resolve(&saved, dir).is_err());
        saved.extra.insert(CONSENT.into(), Value::Null);
        assert!(resolve(&saved, dir).is_err());
        let off = view(&save_choice(&path, dir, false, None, false).unwrap(), dir);
        assert!(!off.enabled && off.screenshots);
        let v = view(
            &save_choice(
                &path,
                dir,
                true,
                Some(RouteChoice::File { path: file }),
                true,
            )
            .unwrap(),
            dir,
        );
        assert_eq!(v.source, "file");
        assert_eq!(
            resolve(&load(&path).unwrap(), dir).unwrap().unwrap().routes,
            original
        );
    }

    #[test]
    fn unified_anthropic_route_respects_protocol_consent_and_price_units() {
        let TestDir(ref dir) = fixture();
        let path = dir.join("settings.json");
        let mut s = Settings {
            usd_cny: 7.,
            ..Default::default()
        };
        s.providers.insert(
            "demo".into(),
            settings::Provider {
                name: "Demo".into(),
                base_url: "https://example.invalid/v1".into(),
                auth: "bearer".into(),
                api_key: "fixture".into(),
                ..Default::default()
            },
        );
        settings::save(&path, &s).unwrap();
        let mut input = choice("https://example.invalid/v1", true);
        if let Some(RouteChoice::Settings {
            route, screenshots, ..
        }) = &mut input
        {
            route.protocol = "anthropic".into();
            route.price.input = 14.;
            route.price.output = 42.;
            *screenshots = false;
        }
        save_choice(&path, dir, true, input, true).unwrap();
        let mut saved = load(&path).unwrap();
        let routes = resolve(&saved, dir).unwrap().unwrap().routes;
        assert_eq!(routes["endpoints"]["main"]["protocol"], "anthropic");
        assert!(routes["endpoints"]["main"].get("json").is_none());
        assert_eq!(routes["endpoints"]["main"]["auth"], "bearer");
        assert_eq!(
            routes["roles"]["execution_decision"]["price"],
            json!({"input": 2., "output": 6.})
        );
        assert_eq!(routes["consent"]["screenshots"], false);
        saved.models.get_mut("phone").unwrap().model = "changed".into();
        assert!(resolve(&saved, dir).is_err());
    }

    #[test]
    fn invalid_provider_or_model_never_changes_the_saved_choice() {
        let TestDir(ref dir) = fixture();
        let path = dir.join("settings.json");
        let url = "https://example.invalid/v1";
        for (base, key, builtin) in [
            (url, " ", ""),
            (url, "test", "anthropic"),
            ("http://example.invalid/v1", "test", ""),
            ("https://example.invalid/v1?key=test", "test", ""),
            ("not-a-url", "test", ""),
        ] {
            let before = serde_json::to_vec(&json!({"providers": {"demo": {
                "baseUrl": base, "apiKey": key, "builtin": builtin
            }}}))
            .unwrap();
            fs::write(&path, &before).unwrap();
            let mut input = choice(base, true);
            if let Some(RouteChoice::Settings { provider, .. }) = &mut input {
                *provider = serde_json::from_value(
                    json!({"id":"demo", "name":"Demo", "baseUrl":base, "builtin":builtin}),
                )
                .unwrap();
            }
            assert!(save_choice(&path, dir, true, input, true).is_err());
            assert_eq!(fs::read(&path).unwrap(), before);
        }
        let local = "http://127.0.0.1:8080/v1";
        fs::write(
            &path,
            serde_json::to_vec(&json!({"providers": {"demo": {
                "baseUrl": local, "apiKey": "test"
            }}}))
            .unwrap(),
        )
        .unwrap();
        let mut empty = choice(local, true);
        if let Some(RouteChoice::Settings { route, .. }) = &mut empty {
            route.model.clear();
        }
        assert!(save_choice(&path, dir, true, empty, true).is_err());
        save_choice(&path, dir, true, choice(local, true), true).unwrap();
        let mut s = load(&path).unwrap();
        s.providers.remove("demo");
        assert!(view(&s, dir).error.is_some());
    }

    #[test]
    fn saves_only_valid_confirmed_choices_and_keeps_other_settings() {
        let fixture = fixture();
        let dir = fixture.0.clone();
        let path = dir.join("settings.json");
        let routes = dir.join("models.json");
        let original = r#"{"webResearch":false}"#;
        fs::write(&path, original).unwrap();
        fs::write(&routes, "{").unwrap();
        assert!(
            save_choice(
                &path,
                &dir,
                true,
                Some(RouteChoice::File {
                    path: routes.clone()
                }),
                true
            )
            .is_err()
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
        fs::write(
            &routes,
            r#"{
            "consent":{"screenshots":false,"uiTree":false,"acknowledgedAt":"2026-12-14"},
            "endpoints":{"fake":{"baseUrl":"https://example.invalid/v1","apiKey":"fixture"}},
            "roles":{"default":{"endpoint":"fake","model":"fixture"}}
        }"#,
        )
        .unwrap();
        assert!(
            save_choice(
                &path,
                &dir,
                true,
                Some(RouteChoice::File {
                    path: routes.clone()
                }),
                false
            )
            .is_err()
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
        assert!(enabled(
            &save_choice(
                &path,
                &dir,
                true,
                Some(RouteChoice::File {
                    path: routes.clone()
                }),
                true
            )
            .unwrap()
        ));
        let s = load(&path).unwrap();
        let config = resolve(&s, &dir).unwrap().unwrap();
        assert_eq!(config.root, dir.canonicalize().unwrap());
        assert_eq!(config.routes["roles"]["default"]["model"], "fixture");
        fs::remove_file(&routes).unwrap();
        assert!(resolve(&s, &dir).is_err());
        let off = view(&save_choice(&path, &dir, false, None, false).unwrap(), &dir);
        assert!(!off.enabled);
        assert_eq!(off.routes_path.as_deref(), Some(routes.as_path()));
        let s = load(&path).unwrap();
        assert!(resolve(&s, &dir).unwrap().is_none());
        assert!(!s.web_research());
        assert_eq!(path_value(&s, ROUTES), Some(routes));
    }
}
