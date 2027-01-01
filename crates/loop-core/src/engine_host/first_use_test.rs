//! Opt-in hardware experiment. The scripted model transport lives inside the engine process.
use super::*;
use anyhow::ensure;
use loop_device::scrcpy::SessionManager;
use std::{path::PathBuf, sync::Mutex, time::Instant};

const APP: &str = "com.xingin.xhs";

type StartLayout = std::collections::BTreeSet<(u16, String, String)>;

async fn restore_start(device: &Device, expected: &mut Option<StartLayout>) -> Result<()> {
    let gw = Gateway::read_only(single_dispatch(device.clone()), Takeover::default());
    let mut previous = None;
    let mut backs = 0;
    for _ in 0..12 {
        let frame = gw.observe(ObserveMode::Tree).await?;
        ensure!(frame.is_in_foreground(APP), "请先打开小红书首页");
        let activity = frame.foreground.as_deref().unwrap_or_default();
        if activity.ends_with(".IndexActivityV2") {
            let tree = frame.tree.context("未取得首页控件树")?;
            // The profile tab uses the same activity and has its own search button.
            let home = tree
                .interesting()
                .any(|n| n.package == APP && n.selected && (n.text == "首页" || n.desc == "首页"));
            let targets = tree
                .interesting()
                .filter(|n| {
                    n.package == APP
                        && n.enabled
                        && n.clickable
                        && (n.text == "搜索" || n.desc == "搜索")
                })
                .count();
            ensure!(targets <= 1, "首页可用搜索控件数为 {targets}");
            let layout: StartLayout = tree
                .nodes
                .into_iter()
                .map(|n| (n.depth, n.class, n.id))
                .collect();
            if home
                && targets == 1
                && previous.as_ref() == Some(&layout)
                && expected.as_ref().is_none_or(|base| base == &layout)
            {
                *expected = Some(layout);
                return Ok(());
            }
            previous = Some(layout);
            tokio::time::sleep(Duration::from_millis(450)).await;
            continue;
        }
        ensure!(
            activity.ends_with(".GlobalSearchActivity"),
            "不在搜索页或首页，停止复位"
        );
        ensure!(
            previous.is_none() && backs < 3,
            "首页切换中断或返回次数超限"
        );
        backs += 1;
        gw.act(&Action::Back).await?;
        tokio::time::sleep(Duration::from_millis(1100)).await;
    }
    anyhow::bail!("请核对底部首页已选中、全局搜索入口唯一且布局与基线一致")
}

#[tokio::test]
#[ignore = "requires LOOP_FIRST_USE_PHONE on Xiaohongshu home, eight local read-only searches"]
async fn device_first_use_pairs() -> Result<()> {
    let repo = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .canonicalize()?;
    let fixture = repo.join("cloud/scripts/device-first-use.ts");
    let serial = std::env::var("LOOP_FIRST_USE_PHONE")?;
    let device = Device::new(
        serial,
        SessionManager::new(repo.join("src-tauri/resources/scrcpy-server")),
    );
    let root = super::tests::TestDir::new();
    let scripts = root.0.join("scripts/host");
    std::fs::create_dir_all(&scripts)?;
    let stage = |name: &str| -> Result<()> {
        let result = std::process::Command::new("node")
            .arg(&fixture)
            .arg(name)
            .arg(&root.0)
            .status()?;
        ensure!(result.success(), "隔离验证失败：{name}");
        Ok(())
    };
    let mut rows = Vec::new();
    let mut layout = None;
    for (name, word) in [
        ("A", "露营"),
        ("B", "咖啡"),
        ("C1", "书桌"),
        ("D1", "书桌"),
        ("D2", "书桌"),
        ("C2", "书桌"),
        ("C3", "书桌"),
        ("D3", "书桌"),
    ] {
        if name == "C1" {
            stage("prepare")?;
        } else if name == "C3" {
            stage("release")?;
        }
        restore_start(&device, &mut layout).await?;
        let source = format!(
            "import {{pathToFileURL}} from 'node:url'; const {{deviceEngine}}=await import(pathToFileURL({}));deviceEngine({});",
            serde_json::to_string(&fixture)?,
            serde_json::to_string(word)?
        );
        std::fs::write(scripts.join("engine-main.ts"), source)?;
        let out = root.0.join(format!("audit-{name}"));
        std::fs::create_dir(&out)?;
        let routes = json!({"consent":{"screenshots":false,"uiTree":true,"acknowledgedAt":"local"},
            "endpoints":{"fixture":{"baseUrl":"http://127.0.0.1:9","apiKey":"fixture"}},
            "roles":{"execution_decision":{"endpoint":"fixture","model":"deterministic-device-test"}}});
        let (_tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let counts = Mutex::new((0u32, 0u32, 0u32, false));
        let events = |event: &Value| {
            let mut count = counts.lock().unwrap();
            let p = &event["payload"];
            match event["type"].as_str() {
                Some("ModelCalled") if p["role"] == "execution_decision" => count.0 += 1,
                Some("ActionRequested") => {
                    count.1 += u32::from(p["replay"]["bundle_id"].is_string());
                    count.2 += u32::from(p["primitive"] == "act.input");
                    eprintln!("{name}: {}", p["primitive"]);
                }
                Some("RunFinished") => count.3 = p["verification"] == "passed",
                _ => {}
            }
            Ok(())
        };
        let start = Instant::now();
        let result = run_phone_task(
            single_dispatch(device.clone()),
            Takeover::default(),
            &root.0,
            &out,
            routes,
            &format!("在小红书搜索「{word}」"),
            APP,
            8,
            "lab",
            &root.0.join(name),
            &events,
            rx,
            None,
            None,
            Duration::from_secs(60),
            true,
        )
        .await?;
        let elapsed = start.elapsed().as_millis();
        let (decisions, hits, inputs, reviewed) = counts.into_inner().unwrap();
        eprintln!(
            "{name}: outcome={} reviewed={reviewed} decisions={decisions} public={hits} inputs={inputs} ms={elapsed}",
            result["outcome"]
        );
        ensure!(
            result["outcome"] == "success" && reviewed && inputs == 1,
            "任务核验或输入次数异常"
        );
        let after = device.observe(ObserveMode::Tree).await;
        ensure!(after.is_in_foreground(APP), "误跳其他应用");
        let tree = after.tree.context("终点读屏失败")?;
        ensure!(
            tree.interesting()
                .any(|n| n.text == word && n.bounds.top < tree.root_bounds().height() / 5)
                && tree.interesting().any(|n| n.text == "综合"),
            "终点搜索词或分类未核实"
        );
        ensure!(
            hits == u32::from(name.starts_with('C')),
            "公共入口命中数不符"
        );
        std::fs::write(
            root.0.join(name).join("device-result.json"),
            serde_json::to_vec(&json!({"decisions":decisions, "hits":hits, "ms":elapsed}))?,
        )?;
        rows.push(decisions);
    }
    stage("verify")?;
    ensure!(
        rows[2] < rows[3] && rows[5] < rows[4] && rows[6] < rows[7],
        "未观察到成对的决策节省"
    );
    Ok(())
}
