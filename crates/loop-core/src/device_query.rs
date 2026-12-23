//! Resolve explicit, read-only device questions locally. Unmatched requests keep
//! the normal chat path, including attachments, selected skills and hooks.
use crate::{Store, devinfo, task_intent, view};
use anyhow::{Result, ensure};
use loop_device::{adb, device::Device, scrcpy::SessionManager};
use regex::Regex;
use serde_json::{Value, json};
use std::{
    sync::{Arc, LazyLock},
    time::Duration,
};

static QUERY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"^(?:请)?(?:帮我)?(?:查看|查一下|查询|查查|看看|检查|看一下|查)?(?:一下)?(?P<target>.+?)(?:的)?(?P<metrics>(?:电量|前台应用|存储空间|剩余空间)(?:(?:和|、|及|，|,)(?:电量|前台应用|存储空间|剩余空间))*)(?:是多少|还有多少|怎么样|如何|呢)?[？?。！!]?$"
).unwrap()
});

static REPORT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
    r"(?i)^(?P<query>.*?)(?:，|,|然后|并且|并|再|顺便)*(?:请)?(?:帮我)?(?:把|将)?(?:刚才的|刚刚的|上次的|这些|这个)?(?:查询结果|检查结果|结果|数据|手机状态)?(?:在电脑上)?(?:整理成|生成|导出为|导出|保存为|写成)(?:一份|一个)?(?:手机状态)?(?P<format>word|docx|markdown|md)?(?:文档|报告|文件)(?:到电脑上)?[。！!？?]?$"
).unwrap()
});

/// Only locally produced observations may be reused in a follow-up. A model
/// reply, pasted context or another thread can never become a device reading.
fn previous_observation(store: &Store, thread: &str) -> Result<Option<String>> {
    use rusqlite::OptionalExtension;
    Ok(store
        .conn()
        .query_row(
            "SELECT json_extract(refs,'$.deviceObservation') FROM message
         WHERE thread_id=?1 AND role='loop' ORDER BY at DESC,rowid DESC LIMIT 1",
            [thread],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?
        .flatten())
}

pub struct Reply {
    pub body: Value,
    pub observation: Option<String>,
    pub file: Option<std::path::PathBuf>,
}

fn write_report(root: &std::path::Path, markdown: &str, word: bool) -> Result<std::path::PathBuf> {
    use std::io::Write;
    let data = if word {
        crate::docx::markdown_to_docx(markdown)?
    } else {
        markdown.as_bytes().to_vec()
    };
    let dir = root.join("workspace").join("reports");
    std::fs::create_dir_all(&dir)?;
    let ext = if word { "docx" } else { "md" };
    let name = format!("手机状态报告-{}.{ext}", crate::runlog::new_id("report"));
    let path = dir.join(name);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&path)?;
    let result = (|| -> Result<()> {
        file.write_all(&data)?;
        file.sync_all()?;
        drop(file);
        let saved = std::fs::read(&path)?;
        ensure!(saved == data, "报告回读不一致");
        if word {
            let mut archive = zip::ZipArchive::new(std::io::Cursor::new(saved))?;
            ensure!(
                archive.by_name("word/document.xml")?.size() > 0,
                "文档正文为空"
            );
        }
        Ok(())
    })();
    if let Err(error) = result {
        let _ = std::fs::remove_file(&path);
        return Err(error);
    }
    Ok(path)
}

async fn deliver(
    observation: String,
    report: Option<bool>,
    root: &std::path::Path,
    fresh: bool,
) -> Result<Reply> {
    let mut steps = if fresh {
        vec!["核对已登记手机", "读取并核验设备当前状态"]
    } else {
        vec!["读取本话题上次采集结果"]
    };
    let mut text = observation.clone();
    let mut file = None;
    if let Some(word) = report {
        let markdown = format!("# 手机状态报告\n\n{observation}");
        let root = root.to_owned();
        let content = markdown.clone();
        match tokio::task::spawn_blocking(move || write_report(&root, &content, word)).await? {
            Ok(path) => {
                let format = if word { "Word" } else { "Markdown" };
                text = format!("{markdown}\n\n{format} 文件已保存到电脑，可在话题工作区打开。");
                steps.push("在电脑上生成并回读报告");
                file = Some(path);
            }
            Err(_) => text = format!("{markdown}\n\n报告保存失败，可从话题工作区手动导出。"),
        }
    }
    Ok(Reply {
        body: json!({"text":text,"steps":steps}),
        observation: Some(observation),
        file,
    })
}

#[derive(Clone, Copy)]
struct Fields {
    battery: bool,
    storage: bool,
    foreground: bool,
}

fn plan(text: &str, phones: &[view::PhoneView]) -> Option<(Fields, Vec<view::PhoneView>)> {
    let compact: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    let captures = QUERY.captures(&compact)?;
    let target = &captures["target"];
    let metrics = &captures["metrics"];
    let fields = Fields {
        battery: metrics.contains("电量"),
        storage: metrics.contains("空间"),
        foreground: metrics.contains("前台应用"),
    };
    let selected = if matches!(
        target,
        "所有手机" | "全部手机" | "每台手机" | "各台手机" | "所有设备" | "全部设备"
    ) {
        phones.to_vec()
    } else if target == "手机" && phones.len() == 1 {
        phones.to_vec()
    } else {
        let matches: Vec<_> = phones
            .iter()
            .filter(|phone| phone.name.split_whitespace().collect::<String>() == target)
            .cloned()
            .collect();
        if matches.len() != 1 {
            return None;
        }
        matches
    };
    Some((fields, selected))
}

fn describe(
    fields: Fields,
    info: &devinfo::DeviceInfo,
    foreground: Option<&str>,
) -> (String, bool) {
    let mut parts = Vec::new();
    let mut complete = true;
    if fields.battery {
        match info.battery.filter(|v| *v <= 100) {
            Some(level) => parts.push(format!("电量 {level}%")),
            None => {
                complete = false;
                parts.push("电量未读到".into());
            }
        }
    }
    if fields.storage {
        match info
            .storage_free
            .zip(info.storage_total)
            .filter(|(free, total)| free <= total && *total > 0)
        {
            Some((free, total)) => parts.push(format!(
                "可用空间 {} / {}",
                devinfo::size_text(free),
                devinfo::size_text(total)
            )),
            None => {
                complete = false;
                parts.push("存储空间未读到".into());
            }
        }
    }
    if fields.foreground {
        match foreground
            .and_then(|app| app.split('/').next())
            .filter(|pkg| !pkg.is_empty())
        {
            Some(pkg) => {
                let name = devinfo::app_name(pkg);
                parts.push(format!(
                    "前台应用 {}",
                    if name.is_empty() { pkg } else { &name }
                ));
            }
            None => {
                complete = false;
                parts.push("前台应用未读到".into());
            }
        }
    }
    (parts.join("，"), complete)
}

async fn observe(
    phone: &view::PhoneView,
    fields: Fields,
    mirrors: Arc<SessionManager>,
    skills: &[crate::skill::Skill],
) -> Result<(devinfo::DeviceInfo, Option<String>)> {
    let device = Device::new(&phone.serial, mirrors);
    let probe = devinfo::probe_script();
    let read = async {
        let raw = adb::run_serial(&phone.serial, &["shell", &probe]).await?;
        let mut info = devinfo::parse(&raw, skills);
        ensure!(
            !info.model.is_empty() || info.battery.is_some(),
            "手机没有返回状态"
        );
        info.battery = info.battery.filter(|level| *level <= 100);
        let foreground = if fields.foreground {
            device.foreground().await?
        } else {
            None
        };
        Ok((info, foreground))
    };
    tokio::time::timeout(Duration::from_secs(12), read).await?
}

fn finish(
    store: &Store,
    phone: &view::PhoneView,
    id: &str,
    fields: Fields,
    outcome: Result<(devinfo::DeviceInfo, Option<String>)>,
) -> Result<(String, bool)> {
    let mut db = store.conn();
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let bound: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM phone WHERE id=?1 AND removed_at IS NULL AND endpoint=?2)",
        rusqlite::params![phone.id, format!("adb:{}", phone.serial)],
        |r| r.get(0),
    )?;
    let (detail, passed) = match outcome {
        Ok((info, app)) if bound => {
            let measured = describe(fields, &info, app.as_deref());
            if measured.1 {
                devinfo::save_conn(&tx, &phone.id, crate::runlog::now_ms(), &info, None)?;
            }
            measured
        }
        Ok(_) => ("手机绑定已变化，请重新检查".into(), false),
        Err(_) => ("未能读取，请检查手机连接和调试授权".into(), false),
    };
    let status = if passed { "completed" } else { "failed" };
    task_intent::set_result_conn(
        &tx,
        id,
        status,
        passed.then_some(detail.as_str()),
        (!passed).then_some(detail.as_str()),
    )?;
    task_intent::summarize_conn(&tx, id, &detail, &detail)?;
    tx.commit()?;
    Ok((detail, passed))
}

pub async fn answer(
    store: &Store,
    mirrors: Arc<SessionManager>,
    thread: &str,
    req: &Value,
    root: &std::path::Path,
    load_skills: impl FnOnce() -> Vec<crate::skill::Skill>,
) -> Result<Option<Reply>> {
    if !req["wake"].is_null()
        || !req["sma"].is_null()
        || ["hooks", "attachments", "aiSkills", "mentions"]
            .iter()
            .any(|k| req[*k].as_array().is_some_and(|a| !a.is_empty()))
    {
        return Ok(None);
    }
    let Some(last) = req["messages"].as_array().and_then(|items| items.last()) else {
        return Ok(None);
    };
    if last["role"] != "user" {
        return Ok(None);
    }
    let text = last["text"].as_str().unwrap_or_default();
    if text.contains("【关联资料") {
        return Ok(None);
    }
    let compact = text.split_whitespace().collect::<String>();
    let output = REPORT.captures(&compact);
    let report = output.as_ref().map(|captures| {
        !captures
            .name("format")
            .is_some_and(|v| matches!(v.as_str().to_ascii_lowercase().as_str(), "md" | "markdown"))
    });
    let query = output
        .as_ref()
        .map(|c| c.name("query").unwrap().as_str())
        .unwrap_or(&compact);
    if query.is_empty() && report.is_some() {
        let Some(previous) = previous_observation(store, thread)? else {
            return Ok(None);
        };
        return Ok(Some(deliver(previous, report, root, false).await?));
    }
    if !QUERY.is_match(query) {
        return Ok(None);
    }
    let Some((fields, phones)) = plan(query, &view::phones(store)?) else {
        return Ok(None);
    };
    if phones.is_empty() {
        return Ok(Some(Reply {
            body: json!({"text":"还没有登记手机，请先在手机页面添加设备。"}),
            observation: None,
            file: None,
        }));
    }
    let skills = Arc::new(load_skills());
    let mut pending = tokio::task::JoinSet::new();
    let mut results = vec![String::new(); phones.len()];
    let mut verified = 0;
    let mut targets = phones.into_iter().enumerate();
    loop {
        while pending.len() < 4 {
            let Some((index, phone)) = targets.next() else {
                break;
            };
            let id = task_intent::create(store, thread, text, None, Some(&phone.id), None)?;
            task_intent::mark_running(store, &id)?;
            let mirrors = mirrors.clone();
            let skills = skills.clone();
            pending.spawn(async move {
                let mut outcome = observe(&phone, fields, mirrors.clone(), &skills).await;
                if outcome.is_err() {
                    tokio::time::sleep(Duration::from_millis(800)).await;
                    outcome = observe(&phone, fields, mirrors, &skills).await;
                }
                (index, phone, id, outcome)
            });
        }
        let Some(joined) = pending.join_next().await else {
            break;
        };
        let (index, phone, id, outcome) = joined?;
        let (detail, passed) = finish(store, &phone, &id, fields, outcome)?;
        verified += usize::from(passed);
        results[index] = format!("{} · {detail}", phone.name);
    }
    let title = format!("已核实 {verified}/{} 台手机", results.len());
    let observation = format!("{title}\n\n{}", results.join("\n\n"));
    Ok(Some(deliver(observation, report, root, true).await?))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_exact_read_only_requests_use_the_local_route() {
        let store = Store::memory().unwrap();
        store.ensure_dev_phone("蓝莓手机").unwrap();
        store.ensure_dev_phone("柚子手机").unwrap();
        let phones = view::phones(&store).unwrap();
        let (fields, all) = plan("查看所有手机电量、前台应用和存储空间", &phones).unwrap();
        assert_eq!(all.len(), 2);
        assert!(fields.battery && fields.storage && fields.foreground);
        assert_eq!(plan("帮我查查蓝莓手机的电量", &phones).unwrap().1.len(), 1);
        for other in [
            "不要查看所有手机电量",
            "查看所有手机电量并给我发消息",
            "查看手机电量",
            "每天查看所有手机电量",
        ] {
            assert!(plan(other, &phones).is_none());
        }
        let (detail, complete) = describe(fields, &devinfo::DeviceInfo::default(), None);
        assert!(!complete && detail.contains("未读到"));
    }
    #[test]
    fn failed_or_rebound_phone_preserves_previous_measurement() -> Result<()> {
        let db = Store::memory()?;
        db.ensure_dev_phone("fixture")?;
        let phone = view::phones(&db)?.remove(0);
        let thread = crate::chat::new_thread(&db, "状态", &[])?;
        let fields = Fields {
            battery: true,
            storage: false,
            foreground: false,
        };
        let old = devinfo::DeviceInfo {
            battery: Some(37),
            ..Default::default()
        };
        devinfo::save(&db, &phone.id, &old, None)?;
        let id = task_intent::create(&db, &thread, "读电量", None, Some(&phone.id), None)?;
        assert!(!finish(&db, &phone, &id, fields, Err(anyhow::anyhow!("offline")))?.1);
        db.conn()
            .execute("UPDATE phone SET endpoint='adb:other'", [])?;
        let id = task_intent::create(&db, &thread, "读电量", None, Some(&phone.id), None)?;
        let new = devinfo::DeviceInfo {
            battery: Some(99),
            ..Default::default()
        };
        assert!(!finish(&db, &phone, &id, fields, Ok((new, None)))?.1);
        assert_eq!(
            devinfo::latest(&db, &phone.id)?.unwrap().info.battery,
            Some(37)
        );
        assert!(task_intent::queued(&db)?.is_empty());
        Ok(())
    }
    #[test]
    fn report_uses_the_previous_local_observation_from_this_thread_only() -> Result<()> {
        let db = Store::memory()?;
        let a = crate::chat::new_thread(&db, "设备", &[])?;
        let b = crate::chat::new_thread(&db, "其他", &[])?;
        let reading = "蓝莓手机 · 电量 37%";
        crate::chat::add_message(
            &db,
            &a,
            "loop",
            reading,
            &json!({"steps":[],"deviceObservation":reading}),
        )?;
        assert_eq!(previous_observation(&db, &a)?.as_deref(), Some(reading));
        assert!(previous_observation(&db, &b)?.is_none());
        crate::chat::add_message(&db, &a, "loop", "其他话题", &Value::Null)?;
        assert!(previous_observation(&db, &a)?.is_none());
        let parsed = REPORT
            .captures("查看所有手机电量，然后生成一份Word报告")
            .unwrap();
        assert_eq!(&parsed["query"], "查看所有手机电量");
        assert_eq!(
            &REPORT.captures("把刚才的结果整理成一份Word报告").unwrap()["query"],
            ""
        );
        let root = std::env::temp_dir().join(crate::runlog::new_id("report-test"));
        let doc = write_report(&root, reading, true)?;
        let mut archive = zip::ZipArchive::new(std::fs::File::open(&doc)?)?;
        let mut xml = String::new();
        std::io::Read::read_to_string(&mut archive.by_name("word/document.xml")?, &mut xml)?;
        assert!(xml.contains(reading));
        drop(archive);
        std::fs::remove_dir_all(root)?;
        Ok(())
    }
}
