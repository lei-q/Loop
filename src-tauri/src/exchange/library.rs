//! Temporary personal album. Never persist gallery metadata, previews or native media IDs.
use super::*;
use std::{collections::HashMap, sync::LazyLock};
struct Offer {
    entry: Value,
    poster: String,
    duration: u64,
    route: Option<String>,
    accepted: Option<String>,
}
struct Library {
    session: String,
    until: i64,
    offers: HashMap<String, Offer>,
}
static LIVE: LazyLock<Mutex<HashMap<String, Library>>> = LazyLock::new(Default::default);
pub(super) fn close(owner: &str) {
    LIVE.lock().unwrap().remove(owner);
}
pub(super) fn entries(owner: &str) -> Vec<Value> {
    let mut live = LIVE.lock().unwrap();
    live.retain(|_, v| v.until > now());
    live.get(owner)
        .map(|v| v.offers.values().map(|o| o.entry.clone()).collect())
        .unwrap_or_default()
}
pub(super) fn desktop(h: &Hub, owner: &str, id: &str, op: &str, v: &Value) -> Result<Value> {
    let mut live = LIVE.lock().unwrap();
    let album = live
        .get_mut(owner)
        .filter(|a| a.until > now())
        .context("相册共享已结束")?;
    let item = album.offers.get_mut(id).context("请刷新相册")?;
    if op == "poster" {
        return Ok(json!([item.poster, item.duration]));
    }
    ensure!(op == "request" && item.route.is_none(), "正在请求原件");
    if let Some(job_id) = &item.accepted {
        let job = get(&h.db.lock().unwrap(), job_id, Some(owner))?;
        ensure!(job.status == "done", "仍在传输或已取消");
        return Ok(json!(job.path));
    }
    item.route = Some(text(v, "route")?.into());
    Ok(Value::Null)
}
pub(super) fn mobile(h: &Hub, who: &Client, op: &str, v: &Value) -> Result<Value> {
    let owner = &who.id;
    let session = text(v, "session")?;
    let mut live = LIVE.lock().unwrap();
    if op == "shareStart" {
        live.insert(
            owner.clone(),
            Library {
                session: session.into(),
                until: now() + 600_000,
                offers: HashMap::new(),
            },
        );
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            rt.spawn(async {
                tokio::time::sleep(std::time::Duration::from_secs(601)).await;
                LIVE.lock().unwrap().retain(|_, lib| lib.until > now());
            });
        }
        return Ok(Value::Null);
    }
    let album = live
        .get_mut(owner)
        .filter(|a| a.session == session && a.until > now())
        .context("相册已关闭")?;
    match op {
        "shareStop" => {
            live.remove(owner);
            Ok(Value::Null)
        }
        "shareOffer" => {
            ensure!(album.offers.len() < 100, "一次最多 100 项");
            let id = text(v, "id")?;
            ensure!(id.starts_with("photo-") && id.len() <= 80, "标识错误");
            let name = safe_name(text(v, "name")?)?;
            let poster = v["poster"].as_str().unwrap_or_default();
            ensure!(
                poster.len() <= 150000 && (poster.is_empty() || poster.starts_with("/9j/")),
                "无效预览"
            );
            let entry = json!({"name":name,"size":v["size"].as_u64().unwrap_or(0),"modified":number(v,"modified")?,
                "kind":if v["video"]==true{"video"}else{"image"},"dir":false,"path":id});
            album.offers.entry(id.into()).or_insert(Offer {
                entry,
                poster: if poster.is_empty() {
                    String::new()
                } else {
                    format!("data:image/jpeg;base64,{poster}")
                },
                duration: number(v, "duration")?,
                route: None,
                accepted: None,
            });
            Ok(Value::Null)
        }
        "shareRequests" => {
            // The acceptance response can be lost before the phone persists its queue.
            // Repeat that request until its first chunk arrives, keeping the original route.
            let db = h.db.lock().unwrap();
            let mut requests = Vec::new();
            for (id, item) in &album.offers {
                let waiting = item
                    .accepted
                    .as_ref()
                    .and_then(|job| get(&db, job, Some(owner)).ok())
                    .is_some_and(|j| j.status == "running" && j.done == 0);
                if item.route.is_some() || waiting {
                    requests.push(id);
                }
            }
            Ok(json!(requests))
        }
        "shareAccept" => {
            let id = text(v, "id")?;
            let item = album.offers.get_mut(id).context("相册已关闭")?;
            if let Some(accepted) = &item.accepted {
                let j = get(&h.db.lock().unwrap(), accepted, Some(owner))?;
                ensure!(
                    j.status == "running"
                        && j.name == text(v, "name")?
                        && j.size == number(v, "size")?,
                    "文件已变化或传输已结束"
                );
                return Ok(j.public());
            }
            let route = item.route.as_deref().context("没有请求")?;
            let job = h.begin(
                owner,
                &who.name,
                id,
                text(v, "name")?,
                number(v, "size")?,
                route,
            )?;
            item.accepted = Some(job.id.clone());
            item.route = None;
            Ok(job.public())
        }
        _ => anyhow::bail!("未知操作"),
    }
}

#[test]
fn gallery_grant_and_revocation() -> Result<()> {
    let root = std::env::temp_dir().join(nonce());
    let h = Hub::new(root.clone())?;
    let who = Client {
        id: nonce(),
        name: "手机".into(),
    };
    let session = json!({"session":"session"});
    let photo = json!({"session":"session","id":"photo-asset","name":"foo.jpg","size":2,"modified":10,"duration":0});
    mobile(&h, &who, "shareStart", &session)?;
    mobile(&h, &who, "shareOffer", &photo)?;
    assert!(mobile(&h, &who, "shareAccept", &photo).is_err());
    assert!(
        desktop(
            &h,
            "other",
            "photo-asset",
            "request",
            &json!({"route":"desktop"})
        )
        .is_err()
    );
    desktop(
        &h,
        &who.id,
        "photo-asset",
        "request",
        &json!({"route":"desktop"}),
    )?;
    let row = mobile(&h, &who, "shareAccept", &photo)?;
    assert_eq!(
        mobile(&h, &who, "shareRequests", &session)?,
        json!(["photo-asset"])
    );
    assert_eq!(mobile(&h, &who, "shareAccept", &photo)?, row);
    h.append(&who.id, text(&row, "id")?, 0, b"o")?;
    assert_eq!(mobile(&h, &who, "shareRequests", &session)?, json!([]));
    h.append(&who.id, text(&row, "id")?, 1, b"k")?;
    assert!(mobile(&h, &who, "shareAccept", &photo).is_err());
    assert_eq!(h.claim(text(&row, "id")?)?, "desktop");
    let path = desktop(
        &h,
        &who.id,
        "photo-asset",
        "request",
        &json!({"route":"desktop"}),
    )?;
    assert_eq!(std::fs::read(path.as_str().unwrap())?, b"ok");
    mobile(&h, &who, "shareStop", &session)?;
    assert!(desktop(&h, &who.id, "photo-asset", "poster", &json!({})).is_err());
    assert!(entries(&who.id).is_empty());
    drop(h);
    fs::remove_dir_all(root)?;
    Ok(())
}
