use super::*;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};
#[test]
fn strict_input_and_routing() {
    for bad in [
        "",
        "http://user:pass@foo:90",
        "http://foo:90,direct://",
        "http://foo:90;https=bar",
        "socks5://host:0",
        "http://foo:1/path",
        "socks5://localhost:65536",
    ] {
        assert!(runtime::proxy(bad).is_err(), "{bad}");
    }
    assert!(runtime::proxy("socks5://127.0.0.1:8020").is_ok());
    assert!(!lookup("xhs").unwrap().global);
    assert!(lookup("youtube").unwrap().global);
    assert!(lookup("https://example.com").is_err());
    for bad in [
        json!({"op":"open","platform":"xhs","url":"bad"}),
        json!({"op":"eval"}),
        json!({"op":"fill","task":"t","files":["anything"]}),
    ] {
        assert!(serde_json::from_value::<Action>(bad).is_err())
    }
}
#[test]
fn canonical_public_links_are_platform_specific() {
    let links = [
        ("xhs", "www.xiaohongshu.com/explore/ab123"),
        ("douyin", "www.douyin.com/video/123"),
        ("bilibili", "www.bilibili.com/video/BV123"),
        (
            "channels",
            "channels.weixin.qq.com/web/pages/feed?exportid=abc",
        ),
        ("kuaishou", "www.kuaishou.com/short-video/abc"),
        ("weibo", "weibo.com/123/abc"),
        ("zhihu", "www.zhihu.com/zvideo/123"),
        ("youtube", "www.youtube.com/watch?v=abc"),
        ("tiktok", "www.tiktok.com/@me/video/123"),
        ("instagram", "www.instagram.com/reel/abc"),
        ("x", "x.com/abc/status/123"),
        ("facebook", "www.facebook.com/me/posts/123"),
        ("threads", "www.threads.com/@me/post/abc"),
        (
            "linkedin",
            "www.linkedin.com/feed/update/urn:li:activity:123",
        ),
    ];
    assert_eq!(SITES.len(), links.len());
    for (platform, link) in links {
        let url = format!("https://{link}");
        let tracked = format!(
            "{url}{}source=tag#fragment",
            if url.contains('?') { "&" } else { "?" }
        );
        assert_eq!(follow::canonical(platform, &tracked), Some(url));
        assert!(follow::canonical(platform, lookup(platform).unwrap().home).is_none());
        assert!(follow::canonical(platform, &format!("http://{link}")).is_none());
        assert!(follow::canonical(platform, &format!("https://attacker.example/{link}")).is_none());
    }
    assert!(follow::canonical("x", "https://user@x.com/id/status/123").is_none());
    assert!(follow::canonical("x", "https://x.com.evil.example/id/status/123").is_none());
}
async fn fixture() -> Result<(String, tokio::task::JoinHandle<()>)> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let url = format!("http://{}/publish", listener.local_addr()?);
    let task = tokio::spawn(async move {
        let mut connections = tokio::task::JoinSet::new();
        while let Ok((mut sock, _)) = listener.accept().await {
            connections.spawn(async move {
                let mut buf = [0; 8192];
                let _ = sock.read(&mut buf).await;
                let html = r#"<meta charset="utf-8"><header>抖音号：demo</header><div class="publish-form"><input placeholder="标题"><textarea placeholder="描述"></textarea><input type="file" accept="image/*" multiple><button onclick="document.title='published'">发布</button></div><div class="data-card"><div>曝光量</div><div>12,345</div></div><div class="data-card">完播率：48%</div><div class="publish-success"><div>发布成功</div><div>fixture</div><a href="https://www.douyin.com/video/1234?source=test">查看作品</a></div>"#;
                let html=if buf.starts_with(b"GET /publish?expired=1 "){r#"<meta charset="utf-8"><button>扫码登录</button>"#}else{html};
                let html=if buf.starts_with(b"GET /publish?creator=1 "){
                    r#"<meta charset="utf-8"><button>扫码登录</button>
                    <script>setTimeout(()=>document.body.innerHTML='<div class="home-card-wrapper"><div class="personal"><div class="base"><div class="others"><div>小红书账号: demo_23</div></div><div class="static description-text"><button><span>3,210</span><span>粉丝数</span></button></div></div></div></div>',700)</script>"#
                }else{html};
                let html = format!("{html}<div id='route'>{}</div>", if buf.starts_with(b"GET http://") {"proxied"} else {"direct"});
                let _=sock.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{html}",html.len()).as_bytes()).await;
            });
        }
    });
    Ok((url, task))
}
async fn loaded(b: &mut Browser, key: &str, url: &str) -> Result<String> {
    b.open(key, url).await?;
    let s = b.attach(key).await?;
    for _ in 0..45 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if b.eval(&s, "!!document.querySelector('textarea')")
            .await
            .is_ok_and(|v| v == true)
        {
            return Ok(s);
        }
    }
    bail!("fixture page failed to load")
}
#[tokio::test]
#[ignore = "requires installed Chrome or Edge"]
async fn chrome_offline_handoff_and_proxy() -> Result<()> {
    let root = std::env::temp_dir()
        .canonicalize()?
        .join(loop_core::runlog::new_id("loop-web-test"));
    let (url, server) = fixture().await?;
    let (proxy_url, proxy) = fixture().await?;
    let local = root.join("cn");
    let proxy_server = proxy_url.trim_end_matches("/publish");
    let mut cn = Browser::start(&local, "test", "").await?;
    let mut gl = Browser::start(&root.join("gl"), "test", proxy_server).await?;
    let s = loaded(&mut cn, "cn", &url).await?;
    cn.eval(&s, "localStorage.setItem('marker','cn')").await?;
    let g = loaded(&mut gl, "gl", &url).await?;
    assert_eq!(
        gl.eval(&g, "document.querySelector('#route').textContent")
            .await?,
        "proxied"
    );
    assert_eq!(
        cn.eval(&s, "document.querySelector('#route').textContent")
            .await?,
        "direct"
    );
    assert_eq!(
        gl.eval(&g, "localStorage.getItem('marker')").await?,
        Value::Null
    );
    let fixed: &'static str = Box::leak(url.clone().into_boxed_str());
    let site = site("douyin", false, fixed, fixed, fixed);
    let data = inspect_tab(
        &mut cn,
        &site,
        "cn",
        &url,
        "metrics",
        "demo",
        Value::Null,
        false,
    )
    .await?;
    let metrics = &data["metrics"];
    assert_eq!(metrics["曝光量"], "12,345");
    assert_eq!(metrics["完播率"], "48%");
    assert!(
        inspect_tab(
            &mut cn,
            &site,
            "cn",
            "https://creator.xiaohongshu.com/",
            "probe",
            "demo",
            Value::Null,
            false
        )
        .await?["status"]
            == "unknown"
    );
    let image = root.join("fixture.png");
    std::fs::write(&image, b"fixture")?;
    let post = Post {
        distribution: None,
        account_ids: vec![],
        browser_binding: None,
        title: "本地测试".into(),
        body: "'\"\n测试 <b>正文</b>".into(),
        files: vec![image],
    };
    fill(&mut cn, &s, &site, "demo", &post).await?;
    let values=cn.eval(&s,"[document.querySelector('input').value,document.querySelector('textarea').value,document.querySelector('[type=file]').files.length,document.title]").await?;
    assert_eq!(values, json!([post.title, post.body, 1, ""]));
    // A different action cannot overwrite an existing draft or work on a login form.
    assert!(fill(&mut cn, &s, &site, "demo", &post).await.is_err());
    cn.eval(&s, "document.body.innerHTML='<button>扫码登录</button>'")
        .await?;
    assert_eq!(
        inspect_tab(
            &mut cn,
            &site,
            "cn",
            &url,
            "probe",
            "demo",
            Value::Null,
            false
        )
        .await?["status"],
        "expired"
    );
    cn.eval(&s,"document.body.innerHTML='<header>抖音号：demo</header><div class=publish-form><input type=file accept=video/*><div class=editor><input placeholder=标题><div class=tiptap contenteditable=true></div><button>发布</button>'").await?;
    let video = root.join("fixture.mp4");
    std::fs::write(&video, b"mock-video")?;
    let clip = Post {
        files: vec![video],
        ..post
    };
    fill(&mut cn, &s, &site, "demo", &clip).await?;
    assert_eq!(
        cn.eval(&s, "document.querySelector('[type=file]').files[0].name")
            .await?,
        "fixture.mp4"
    );
    assert_eq!(
        cn.eval(&s, "document.querySelector('.tiptap').innerText")
            .await?,
        clip.body
    );
    proxy.abort();
    let _ = proxy.await;
    gl.open("down", &format!("{url}?proxy=down")).await?;
    let blocked = gl.attach("down").await?;
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(
        gl.eval(&blocked, "!!document.querySelector('textarea')")
            .await?,
        false
    );
    assert_eq!(
        gl.eval(&blocked, "document.documentURI.startsWith('chrome-error:')")
            .await?,
        true
    );
    gl.close().await;
    cn.close().await;
    let mut cn = Browser::start(&local, "test", "").await?;
    let s = loaded(&mut cn, "cn", &url).await?;
    assert_eq!(cn.eval(&s, "localStorage.getItem('marker')").await?, "cn");
    cn.close().await;
    server.abort();
    let _ = std::fs::remove_dir_all(&root);
    Ok(())
}
/// Exercise desktop command payloads against a loopback creator console, never a social account.
#[tokio::test]
#[ignore = "requires Chrome or Edge"]
async fn desktop_browser_workflow() -> Result<()> {
    use crate::engine::{AgentSlot, Engine, Paths};
    use loop_core::{Store, orchestrator::Orchestrator, social};
    use std::{path::PathBuf, sync::Arc};
    let home = std::env::temp_dir().join(loop_core::runlog::new_id("loop-console"));
    let settings = home.join("settings.json");
    let store = Arc::new(Store::memory()?);
    let account = store.add_platform_account("disconnected", "cn", "@creator", "douyin")?;
    let jar = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources/scrcpy-server");
    let mgr = loop_device::scrcpy::SessionManager::new(jar.clone());
    let agent = Arc::new(AgentSlot::new(store.clone()));
    let orch = Orchestrator::new(
        store.clone(),
        agent.clone(),
        Arc::new(|_| panic!("must not touch phone")),
        Default::default(),
    );
    let engine = Arc::new(Engine {
        core: Default::default(),
        store: store.clone(),
        orch,
        agent,
        mirrors: mgr.clone(),
        paths: Paths {
            settings: settings.clone(),
            skills: home.join("skills"),
            runs: home.join("runs"),
            agent: Default::default(),
        },
        stop: Default::default(),
        tunnels: Default::default(),
        health: Default::default(),
        bus: crate::bus::EventBus::new(),
        chats: Default::default(),
        holders: Default::default(),
        approvals: Default::default(),
        computer_questions: Default::default(),
        computer_threads: Default::default(),
        rtc: loop_rtc::RtcHost::new(crate::live::ice_config()),
        pending_errands: Default::default(),
        thread_files: Default::default(),
        turns: Default::default(),
        wake_queue: Default::default(),
    });
    let state = AppState {
        mgr,
        store: store.clone(),
        engine,
        ws_port: 0,
        ws_token: String::new(),
        audio: loop_device::audio::AudioPlayer::new(jar),
        account: Arc::new(crate::account::Account::new(home.clone(), settings)),
    };
    let (url, server) = fixture().await?;
    let url: &'static str = Box::leak(url.into_boxed_str());
    let sites = [
        site("douyin", false, url, url, url),
        site("weibo", false, url, url, url),
        site("bilibili", false, url, url, url),
        site("channels", false, url, url, url),
        site("xhs", false, url, url, url),
        site("youtube", true, url, url, url),
    ];
    let call = |action| execute(&state, action, &sites);
    assert!(
        call(Action::Open {
            profile: 0,
            platform: "youtube".into()
        })
        .await
        .is_err()
    );
    assert!(
        call(Action::Open {
            profile: 0,
            platform: "other".into()
        })
        .await
        .is_err()
    );
    for (platform, markup, identity) in [
        (
            "bilibili",
            r#"<div class="cc-header-v2__user"><a class="cc-header-v2__avatar" href="https://space.bilibili.com/345678">头像</a><span class="user-name">测试作者</span></div>"#,
            "345678",
        ),
        (
            "channels",
            r#"<div class="finder-card finder-info"><div class="finder-info-container"><h2 class="finder-nickname">测试作者</h2><div class="finder-uniq-id-wrap">视频号ID:<div><span class="finder-uniq-id">sph_Test</span></div></div></div></div>"#,
            "sph_Test",
        ),
        (
            "weibo",
            r#"<a title="测试作者" href="/u/123456"><div class="woo-tab-item-main"><img width="24" height="24" class="_avatar_demo_50"></div></a>"#,
            "123456",
        ),
        (
            "xhs",
            r#"<div class="home-card-wrapper"><div class="personal"><div class="base"><div class="account-name">测试作者</div><div class="others"><div>小红书账号: demo_23</div></div></div></div></div>"#,
            "demo_23",
        ),
    ] {
        let watch = || Action::Watch {
            profile: 0,
            platform: platform.into(),
        };
        let open = || Action::Open {
            profile: 0,
            platform: platform.into(),
        };
        assert_eq!(call(watch()).await?["status"], "closed");
        {
            let mut lock = slot(false).lock().await;
            let b = instance(&state, &owner(&state), false, 0, &mut lock).await?;
            // Keep an authenticated home tab open when the login target changes.
            let home = tauri::Url::parse(url)?.join("/")?;
            let session = loaded(b, platform, home.as_str()).await?;
            b.eval(
                &session,
                &format!("document.body.innerHTML={}", json!(markup)),
            )
            .await?;
            b.detach(&session).await;
            let session = loaded(b, platform, url).await?;
            b.eval(
                &session,
                "document.body.innerHTML='<button>扫码登录</button>'",
            )
            .await?;
            b.detach(&session).await;
        }
        let data = call(watch()).await?;
        assert_eq!(data["identity"], identity);
        assert_eq!(data["displayName"], "测试作者");
        call(open()).await?;
        let add = |value: &str| Action::Add {
            profile: 0,
            platform: platform.into(),
            identity: value.into(),
            handle: "测试作者".into(),
        };
        assert!(call(add("wrong")).await.is_err());
        call(add(identity)).await?;
        let added = call(Action::List).await?;
        let row = &added["bindings"][0];
        assert_eq!(row["identity"], identity);
        assert_eq!(row["health"], "online");
        assert_eq!(row["platform"], platform);
        assert_eq!(row["standalone"], true);
        if platform == "xhs" {
            let id = row["id"].as_str().unwrap().to_owned();
            let home = Box::leak(format!("{url}?creator=1").into_boxed_str());
            let creator = [site("xhs", false, home, home, home)];
            call(Action::Schedule {
                id: id.clone(),
                minutes: 60,
            })
            .await?;
            execute(&state, Action::Collect { id: id.clone() }, &creator).await?;
            let collected = call(Action::List).await?;
            let saved = &collected["bindings"][0];
            assert_eq!(saved["health"], "online");
            assert_eq!(saved["samples"][0]["metrics"]["粉丝"], "3,210");
            assert_eq!(saved["samples"][0]["scope"], "账号主页 · 当前累计");
            let login = Box::leak(format!("{url}?expired=1").into_boxed_str());
            let stale = [site("xhs", false, login, login, login)];
            assert!(
                execute(&state, Action::Check { id: id.clone() }, &stale)
                    .await
                    .is_err()
            );
            let conflict = call(Action::List).await?;
            assert_eq!(conflict["bindings"][0]["health"], "unknown");
            assert!(
                conflict["bindings"][0]["detail"]
                    .as_str()
                    .unwrap()
                    .contains("不一致")
            );
            execute(&state, Action::Check { id: id.clone() }, &creator).await?;
            assert_eq!(call(Action::List).await?["bindings"][0]["health"], "online");
            call(Action::Schedule { id, minutes: 0 }).await?;
        }
        call(Action::Unbind {
            id: row["id"].as_str().unwrap().into(),
        })
        .await?;
        let mobile = store.add_platform_account("disconnected", "cn", "手机账号", platform)?;
        let bind = || Action::Bind {
            profile: 0,
            platform: platform.into(),
            account: mobile.clone(),
            identity: identity.into(),
        };
        {
            let mut lock = slot(false).lock().await;
            let b = lock.get_mut(&0).unwrap();
            // The identified home is still open. Another tab now shows a different account.
            let session = loaded(b, platform, url).await?;
            b.eval(
                &session,
                &format!(
                    "document.body.innerHTML={}",
                    json!(markup.replace(identity, "654321"))
                ),
            )
            .await?;
            b.detach(&session).await;
        }
        assert_eq!(call(watch()).await?["status"], "ambiguous");
        assert!(call(bind()).await.is_err());
        assert_eq!(call(Action::List).await?["bindings"], json!([]));
        {
            let mut lock = slot(false).lock().await;
            let b = lock.get_mut(&0).unwrap();
            let session = b.attach(platform).await?;
            b.eval(&session, "document.body.innerHTML=''").await?;
            b.detach(&session).await;
        }
        call(bind()).await?;
        let linked = call(Action::List).await?;
        let row = &linked["bindings"][0];
        assert_eq!(row["accountId"], mobile);
        assert_eq!(row["identity"], identity);
        assert_eq!(row["standalone"], false);
        call(Action::Unbind {
            id: row["id"].as_str().unwrap().into(),
        })
        .await?;
    }
    let watch = || Action::Watch {
        profile: 0,
        platform: "douyin".into(),
    };
    assert_eq!(call(watch()).await?["status"], "closed");
    call(Action::Open {
        profile: 0,
        platform: "douyin".into(),
    })
    .await?;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(call(watch()).await?["identity"], "demo");
    {
        let mut lock = slot(false).lock().await;
        let b = lock.get_mut(&0).unwrap();
        let session = b.attach("douyin").await?;
        b.eval(
            &session,
            "document.querySelector('header').innerText='抖音号：switched'",
        )
        .await?;
        b.detach(&session).await;
    }
    call(Action::Open {
        profile: 0,
        platform: "douyin".into(),
    })
    .await?;
    assert_eq!(call(watch()).await?["identity"], "switched");
    let add = |who: &str| Action::Add {
        profile: 0,
        platform: "douyin".into(),
        identity: who.into(),
        handle: "浏览器专用".into(),
    };
    assert!(call(add("demo")).await.is_err());
    call(add("switched")).await?;
    let added = call(Action::List).await?;
    assert_eq!(added["bindings"][0]["standalone"], true);
    call(Action::Unbind {
        id: added["bindings"][0]["id"].as_str().unwrap().into(),
    })
    .await?;
    {
        let mut lock = slot(false).lock().await;
        let b = lock.get_mut(&0).unwrap();
        let session = b.attach("douyin").await?;
        b.eval(
            &session,
            "document.querySelector('header').innerText='抖音号：demo'",
        )
        .await?;
        b.detach(&session).await;
    }
    call(Action::Bind {
        profile: 0,
        platform: "douyin".into(),
        account: account.clone(),
        identity: "demo".into(),
    })
    .await?;
    let id = call(Action::List).await?["bindings"][0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    // Both windows use the local fixture, but their login pages must be independent.
    call(Action::Open {
        platform: "douyin".into(),
        profile: 1,
    })
    .await?;
    tokio::time::sleep(Duration::from_millis(500)).await;
    {
        let mut region = slot(false).lock().await;
        let other = region.get_mut(&1).unwrap();
        let session = other.attach("douyin").await?;
        other
            .eval(
                &session,
                "document.querySelector('header').innerText='抖音号：another'",
            )
            .await?;
        other.detach(&session).await;
    }
    call(Action::Add {
        platform: "douyin".into(),
        profile: 1,
        identity: "another".into(),
        handle: "第二个账号".into(),
    })
    .await?;
    assert_eq!(call(watch()).await?["identity"], "demo");
    let another = call(Action::Watch {
        platform: "douyin".into(),
        profile: 1,
    })
    .await?;
    assert_eq!(another["identity"], "another");
    let all = db::bindings(&store, &owner(&state))?;
    assert_eq!(all.len(), 2);
    let second = all.iter().find(|b| b.profile == 1).unwrap();
    call(Action::Unbind {
        id: second.id.clone(),
    })
    .await?;
    let expired_url: &'static str = Box::leak(format!("{url}?expired=1").into_boxed_str());
    let expired = [site("douyin", false, expired_url, url, expired_url)];
    call(Action::Analytics { id: id.clone() }).await?;
    tokio::time::sleep(Duration::from_millis(500)).await;
    let data = call(Action::Read { id: id.clone() }).await?;
    assert_eq!(data["完播率"], "48%");
    call(Action::Save {
        id: id.clone(),
        scope: "近一周".into(),
        metrics: serde_json::from_value(data)?,
    })
    .await?;
    let post = Post {
        distribution: None,
        browser_binding: Some(id.clone()),
        account_ids: vec![account],
        title: "fixture".into(),
        body: "test".into(),
        files: vec![],
    };
    let (blocked, _) = crate::publish_check::evaluate_with_sites(&state, &post, &expired)
        .await
        .map_err(anyhow::Error::msg)?;
    assert!(
        serde_json::to_value(&blocked)?["rows"][0]["blocked"]
            .to_string()
            .contains("登录已失效")
    );
    let alerts = call(Action::Alerts).await?;
    assert_eq!(alerts.as_array().unwrap().len(), 1);
    call(Action::Acknowledge {
        id: id.clone(),
        alert: alerts[0].as_str().unwrap().to_owned(),
    })
    .await?;
    assert_eq!(call(Action::Alerts).await?, json!([]));
    let (report, checked) = crate::publish_check::evaluate_with_sites(&state, &post, &sites)
        .await
        .map_err(anyhow::Error::msg)?;
    let fingerprint = serde_json::to_value(&report)?["fingerprint"]
        .as_str()
        .unwrap()
        .to_owned();
    report.verify(&fingerprint).map_err(anyhow::Error::msg)?;
    let receipt = social::prepare_checked(&store, &post, &checked)?;
    let task = receipt[0].task_id.clone();
    let list = call(Action::List).await?;
    assert_eq!(list["bindings"][0]["samples"][0]["scope"], "近一周");
    assert_eq!(list["jobs"][0]["task"], task);
    call(Action::Prepare { task: task.clone() }).await?;
    tokio::time::sleep(Duration::from_millis(500)).await;
    {
        let mut lock = slot(false).lock().await;
        let b = lock.get_mut(&0).unwrap();
        let session = b.attach(&task).await?;
        b.eval(
            &session,
            "document.querySelector('header').innerText='抖音号：other'",
        )
        .await?;
    }
    assert!(call(Action::Fill { task: task.clone() }).await.is_err());
    assert_eq!(call(Action::List).await?["jobs"][0]["attempted"], false);
    assert_eq!(call(Action::Alerts).await?.as_array().unwrap().len(), 1);
    {
        let mut lock = slot(false).lock().await;
        let b = lock.get_mut(&0).unwrap();
        let session = b.attach(&task).await?;
        b.eval(
            &session,
            "document.querySelector('header').innerText='抖音号：demo'",
        )
        .await?;
    }
    let fill = call(Action::Fill { task: task.clone() }).await?;
    assert!(fill.as_str().unwrap().contains("已尝试填写"));
    assert!(call(Action::Fill { task: task.clone() }).await.is_err());
    assert_eq!(call(Action::Alerts).await?, json!([]));
    call(Action::Resolve {
        task: task.clone(),
        published: true,
    })
    .await?;
    assert_eq!(
        call(Action::List).await?["results"][0]["link"],
        "https://www.douyin.com/video/1234"
    );
    call(Action::Schedule {
        id: id.clone(),
        minutes: 30,
    })
    .await?;
    let now = loop_core::runlog::now_ms();
    for _ in 0..2 {
        check::tick(&state, &sites, now, false).await?;
    }
    let list = call(Action::List).await?;
    let samples = list["bindings"][0]["samples"].as_array().unwrap();
    assert_eq!(samples.len(), 2);
    assert_eq!(samples[0]["automatic"], true);
    check::tick(&state, &expired, now + 1800000, false).await?;
    let list = call(Action::List).await?;
    assert_eq!(list["bindings"][0]["health"], "expired");
    assert_eq!(list["bindings"][0]["samples"].as_array().unwrap().len(), 2);
    assert_eq!(call(Action::Alerts).await?.as_array().unwrap().len(), 1);
    call(Action::Close { global: false }).await?;
    assert_eq!(call(Action::List).await?["bindings"][0]["intervalMin"], 0);
    assert_eq!(call(Action::List).await?["jobs"], json!([]));
    call(Action::Unbind { id }).await?;
    server.abort();
    let _ = std::fs::remove_dir_all(&home);
    Ok(())
}
