//! A physical phone can have several ADB endpoints. Only a unique, verified
//! match can move an existing binding. The cloud adapter owns its own tunnels.
use crate::engine::Engine;
use anyhow::{Result, ensure};
use loop_core::{
    Store,
    runlog::{new_id, now_ms},
    view::{self, PhoneView},
};
use loop_device::adb;
use rusqlite::{OptionalExtension, params};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{collections::HashMap, time::Duration};
use tokio::time::timeout;

#[derive(Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    #[serde(skip)]
    pub(crate) fingerprint: Option<String>,
    pub paused: bool,
    pub state: String,
    pub checked_at: i64,
    pub last_seen: Option<i64>,
    pub failures: i64,
    pub reason: String,
}
pub fn link(store: &Store, id: &str) -> Result<Link> {
    Ok(store.conn().query_row("SELECT fingerprint,mode,state,checked_at,last_seen,failures,reason FROM phone_link WHERE phone_id=?1",
        [id],|r|Ok(Link{fingerprint:r.get(0)?,paused:r.get::<_,String>(1)?=="paused",state:r.get(2)?,checked_at:r.get(3)?,last_seen:r.get(4)?,failures:r.get(5)?,reason:r.get(6)?})).optional()?.unwrap_or_default())
}

pub fn record(
    store: &Store,
    p: &PhoneView,
    status: &str,
    reason: &str,
    key: Option<&str>,
    serial: &str,
) -> Result<bool> {
    let now = now_ms();
    let mut c = store.conn();
    let tx = c.transaction()?;
    let before:Option<(String,String)>=tx.query_row("SELECT coalesce(l.state,'checking'),coalesce(l.mode,'auto')
       FROM phone p LEFT JOIN phone_link l ON p.id=l.phone_id WHERE p.id=?1 AND p.removed_at IS NULL AND p.endpoint=?2",
       params![p.id,format!("adb:{}",p.serial)],|r| Ok((r.get(0)?,r.get(1)?))).optional()?;
    let Some((old, mode)) = before else {
        return Ok(false);
    };
    if mode == "paused" {
        return Ok(false);
    }
    let changed = serial != p.serial;
    if changed {
        ensure!(
            p.cloud.is_none() && status == "online" && key.is_some(),
            "无法核实设备身份"
        );
        ensure!(tx.execute("UPDATE phone SET endpoint=?2 WHERE id=?1 AND provider IS NULL
            AND (SELECT count(*) FROM phone_link WHERE fingerprint=?3)=1
            AND EXISTS(SELECT 1 FROM phone_link WHERE phone_id=?1 AND fingerprint=?3)
            AND NOT EXISTS(SELECT 1 FROM phone WHERE id<>?1 AND removed_at IS NULL AND (endpoint=?2 OR id=?4))
            AND NOT EXISTS(SELECT 1 FROM run WHERE phone_id=?1 AND status='running')
            AND NOT EXISTS(SELECT 1 FROM transfer WHERE phone_id=?1 AND status IN ('queued','running'))",
            params![p.id,format!("adb:{serial}"),key,serial])?==1,"连接已被占用或存在多个匹配，请核对原手机");
    }
    let online = status == "online";
    tx.execute("INSERT INTO phone_link(phone_id,fingerprint,state,checked_at,last_seen,failures,reason)
        VALUES(?1,?2,?3,?4,?5,?6,?7)
        ON CONFLICT(phone_id) DO UPDATE SET fingerprint=coalesce(fingerprint,excluded.fingerprint),
        state=excluded.state,checked_at=excluded.checked_at,last_seen=coalesce(excluded.last_seen,last_seen),
        failures=CASE WHEN excluded.state='online' THEN 0 ELSE failures+1 END,reason=excluded.reason",
        params![p.id,key,status,now,online.then_some(now),!online,reason])?;
    if changed || old != status {
        let kind = if changed {
            "device.moved"
        } else if online {
            "device.connected"
        } else if status == "mismatch" {
            "device.mismatch"
        } else {
            "device.disconnected"
        };
        tx.execute(
            "INSERT INTO device_event(kind,phone_id,object_id) VALUES(?1,?2,?3)",
            params![kind, p.id, new_id("link")],
        )?;
    }
    tx.commit()?;
    Ok(changed || old != status)
}

fn identity(values: &str) -> Option<String> {
    let mut parts = values.lines().map(str::trim);
    let hw = parts.next()?;
    let user = parts.next()?;
    if hw.len() < 4
        || matches!(hw, "unknown" | "null" | "0123456789ABCDEF")
        || hw.chars().all(|v| v == '0')
        || user.len() != 16
        || !user.bytes().all(|c| c.is_ascii_hexdigit())
        || user == "0000000000000000"
    {
        return None;
    }
    Some(format!(
        "{:x}",
        Sha256::digest(format!("loop-phone-v1\n{hw}\n{user}"))
    ))
}
pub async fn probe(serial: &str) -> Option<String> {
    let data = timeout(
        Duration::from_secs(4),
        adb::run_serial(
            serial,
            &[
                "shell",
                "getprop ro.serialno; settings get secure android_id",
            ],
        ),
    )
    .await
    .ok()?
    .ok()?;
    identity(&data)
}
pub fn previous(store: &Store, key: &str) -> Result<Option<String>> {
    let c = store.conn();
    let mut stmt=c.prepare("SELECT p.id FROM phone p JOIN phone_link l ON l.phone_id=p.id WHERE p.provider IS NULL AND p.removed_at IS NULL AND l.fingerprint=?1")?;
    let ids = stmt
        .query_map([key], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    ensure!(
        ids.len() <= 1,
        "手机身份匹配多条记录，请在设备页核对后再连接"
    );
    Ok(ids.into_iter().next())
}

fn delay(active: bool, link: &Link) -> i64 {
    if active {
        3000
    } else if link.state == "online" {
        60_000
    } else {
        (5000_i64 << link.failures.clamp(0, 4)).min(60_000)
    }
}

pub async fn scan(e: &Engine, force: Option<&str>) -> Result<(Vec<PhoneView>, Vec<String>)> {
    static PHYSICAL: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _scan = PHYSICAL.lock().await;
    let all = view::phones(&e.store)?;
    let list = timeout(Duration::from_secs(6), adb::list_devices()).await??;
    let mut online: Vec<String> = list
        .iter()
        .filter(|d| d.state == "device")
        .map(|d| d.serial.clone())
        .collect();
    let mut candidates: Option<HashMap<String, Vec<String>>> = None;
    let mut ready = vec![];
    for mut p in all.iter().cloned() {
        let l = link(&e.store, &p.id)?;
        if l.paused {
            continue;
        }
        let connected = online.contains(&p.serial);
        if p.cloud.is_some() {
            // Only the VMAOS supervisor reconnects or renews this transport.
            if connected && l.state == "online" {
                ready.push(p)
            }
            continue;
        }
        if force.is_some_and(|id| id != p.id) {
            continue;
        }
        let transferring=e.store.conn().query_row("SELECT EXISTS(SELECT 1 FROM transfer WHERE phone_id=?1 AND status IN ('queued','running'))",[&p.id],|r|r.get::<_,bool>(0))?;
        let active = transferring
            || p.running.is_some()
            || e.orch.is_reserved(&p.id)
            || e.orch.takeover(&p.id).is_held();
        if force.is_none()
            && connected == (l.state == "online")
            && now_ms() - l.checked_at < delay(active, &l)
        {
            if connected {
                ready.push(p);
            }
            continue;
        }
        let mut serial = p.serial.clone();
        let mut present = connected;
        let mut reason = "未找到已授权的连接，请检查数据线、无线调试或网络";
        if !present && serial.contains(':') && !serial.starts_with("127.0.0.1:") {
            present = matches!(
                timeout(Duration::from_secs(5), adb::connect(&serial)).await,
                Ok(Ok(_))
            ) && matches!(timeout(Duration::from_secs(3),adb::run_serial(&serial,&["get-state"])).await,Ok(Ok(s)) if s.trim()=="device");
            if present {
                online.push(serial.clone());
                e.health.lock().unwrap().adb_reconnects += 1;
            }
        }
        let mut key = if present { probe(&serial).await } else { None };
        let mismatch = present && l.fingerprint.is_some() && l.fingerprint != key;
        if (!present || mismatch)
            && !active
            && let Some(expected) = l.fingerprint.as_ref()
        {
            // Consume ADB's discovered and already authorised transports only.
            // No IP scanning or pairing with new devices.
            if candidates.is_none() {
                let mut map: HashMap<String, Vec<String>> = HashMap::new();
                for other in online.iter().filter(|s| {
                    !s.starts_with("127.0.0.1:") && !all.iter().any(|q| &q.serial == *s)
                }) {
                    if let Some(k) = probe(other).await {
                        map.entry(k).or_default().push(other.clone())
                    }
                }
                candidates = Some(map);
            }
            if let Some(found) = candidates.as_ref().and_then(|m| m.get(expected)) {
                if found.len() == 1
                    && previous(&e.store, expected).ok().flatten().as_deref() == Some(&p.id)
                {
                    serial = found[0].clone();
                    key = Some(expected.clone());
                    present = true;
                } else {
                    reason = "发现多个连接，请在添加手机时明确选择要使用的连接";
                }
            }
        }
        let (status, reason) = if !present {
            (
                "offline",
                if list
                    .iter()
                    .any(|d| d.serial == serial && d.state == "unauthorized")
                {
                    "请在手机上确认 USB 调试授权"
                } else {
                    reason
                },
            )
        } else if l.fingerprint.is_some() && l.fingerprint != key {
            (
                "mismatch",
                "当前地址的设备身份不符或无法核实，已暂停自动操作",
            )
        } else {
            ("online", "")
        };
        match record(&e.store, &p, status, reason, key.as_deref(), &serial) {
            Ok(true) => {
                if serial != p.serial || status != "online" {
                    e.orch.takeover(&p.id).invalidate_observation();
                    e.mirrors.stop(&p.serial);
                }
                if p.serial != serial {
                    e.mirrors.set_device_options(
                        &serial,
                        loop_device::scrcpy::MirrorOptions::quality(&p.quality),
                    );
                    p.serial = serial;
                }
                e.orch.notify(
                    if status == "online" {
                        "phone_connected"
                    } else {
                        "phone_offline"
                    },
                    &p.id,
                    reason,
                );
            }
            Ok(false) => {
                let current = link(&e.store, &p.id)?;
                if current.paused || current.state != "online" || serial != p.serial {
                    continue;
                }
            }
            Err(err) => {
                log::warn!("更新手机连接失败：{err:#}");
                continue;
            }
        }
        if status == "online" {
            ready.push(p)
        }
    }
    Ok((ready, online))
}

pub fn cloud_state(store: &Store, id: &str, online: bool) -> Result<()> {
    let mut c = store.conn();
    let tx = c.transaction()?;
    let status = if online { "online" } else { "offline" };
    let old: Option<String> = tx
        .query_row(
            "SELECT state FROM phone_link WHERE phone_id=?1",
            [id],
            |r| r.get(0),
        )
        .optional()?;
    let now = now_ms();
    tx.execute("INSERT INTO phone_link(phone_id,state,reason,checked_at,last_seen,failures)
        VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(phone_id) DO UPDATE SET state=excluded.state,reason=excluded.reason,
        checked_at=excluded.checked_at,last_seen=coalesce(excluded.last_seen,last_seen),
        failures=CASE WHEN excluded.failures=0 THEN 0 ELSE failures+1 END
        WHERE mode='auto' AND (state<>excluded.state OR ?4-checked_at>30000)",
        params![id,status,if online {""} else {"云机自动化通道未连接，检查云机状态和服务授权"},now,online.then_some(now),!online])?;
    if old.as_deref() != Some(status) {
        tx.execute(
            "INSERT INTO device_event(kind,phone_id,object_id) VALUES(?1,?2,?3)",
            params![
                if online {
                    "device.connected"
                } else {
                    "device.disconnected"
                },
                id,
                new_id("cloud")
            ],
        )?;
    }
    tx.commit()?;
    Ok(())
}

fn details(store: &Store, id: &str) -> Result<serde_json::Value> {
    use serde_json::json;
    let connection = link(store, id)?;
    let state = loop_core::devinfo::latest(store, id)?;
    let c = store.conn();
    let mut stmt=c.prepare("SELECT id,skill_id,status,account_id,error, json_extract(checkpoint,'$.inFlight.kind')
       FROM run WHERE phone_id=?1 AND (status IN ('running','waiting','queued','yielded') OR
       (status='failed' AND json_extract(checkpoint,'$.inFlight') IS NOT NULL)) ORDER BY status='failed' DESC, planned_at")?;
    let jobs=stmt.query_map([id],|r|Ok(json!({"id":r.get::<_,String>(0)?,"skill":r.get::<_,String>(1)?,
        "status":r.get::<_,String>(2)?,"accountId":r.get::<_,Option<String>>(3)?,"pending":r.get::<_,Option<String>>(5)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
    let mut stmt=c.prepare("SELECT app,business,checked_at,available FROM notice_source WHERE phone_id=?1 ORDER BY app")?;
    let sources = stmt
        .query_map([id], |r| {
            Ok(
                json!({"app":r.get::<_,String>(0)?,"business":r.get::<_,bool>(1)?,
        "at":r.get::<_,Option<i64>>(2)?,"available":r.get::<_,Option<bool>>(3)?}),
            )
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut stmt = c.prepare(
        "SELECT DISTINCT a.handle FROM ask k JOIN account a ON a.id=k.account_id
       WHERE a.phone_id=?1 AND k.status='open' AND k.kind='login' AND a.removed_at IS NULL",
    )?;
    let login = stmt
        .query_map([id], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(
        json!({"connection":connection,"jobs":jobs,"sources":sources,"login":login,
        "storageFree":state.as_ref().and_then(|s|s.info.storage_free),"storageTotal":state.as_ref().and_then(|s|s.info.storage_total),
        "measured":state.map(|s|s.at)}),
    )
}

async fn health(
    e: &Engine,
    id: &str,
    action: &str,
    app: Option<String>,
) -> Result<serde_json::Value> {
    let p = view::phones(&e.store)?
        .into_iter()
        .find(|p| p.id == id)
        .ok_or_else(|| anyhow::anyhow!("找不到这部手机"))?;
    match action {
        "status" => {}
        "watch" | "unwatch" => loop_core::device_events::watch_business(
            &e.store,
            id,
            app.as_deref().unwrap_or_default(),
            action == "watch",
        )?,
        "pause" => {
            ensure!(p.cloud.is_none(), "云机由平台管理连接");
            ensure!(
                p.running.is_none() && !e.orch.is_reserved(id) && !e.orch.takeover(id).is_held(),
                "设备正在使用，结束任务或交还后再暂停"
            );
            ensure!(e.store.conn().execute("INSERT INTO phone_link(phone_id,state,mode,reason)
                SELECT ?1,'paused','paused','已主动暂停，等待你恢复连接'
                WHERE NOT EXISTS(SELECT 1 FROM transfer WHERE phone_id=?1 AND status IN ('running','queued'))
                AND NOT EXISTS(SELECT 1 FROM run WHERE phone_id=?1 AND status='running')
                ON CONFLICT(phone_id) DO UPDATE SET mode='paused',state='paused',reason=excluded.reason", [id])?==1,
                "有任务或传输正在进行，请稍后再试");
            e.mirrors.stop(&p.serial);
            if p.serial.contains(':') {
                let _ = adb::disconnect(&p.serial).await;
            }
            e.orch.notify("phone_offline", id, "已主动暂停");
        }
        "retry" => {
            if p.cloud.is_some() {
                e.ensure_cloud_phones().await;
            } else {
                e.store.conn().execute("UPDATE phone_link SET mode='auto',state='checking',reason='正在核对手机身份' WHERE phone_id=?1 AND mode='paused'",[id])?;
                scan(e, Some(id)).await?;
            }
            if link(&e.store, id)?.state == "online" {
                let current = view::phones(&e.store)?
                    .into_iter()
                    .find(|p| p.id == id)
                    .ok_or_else(|| anyhow::anyhow!("手机已移除"))?;
                timeout(Duration::from_secs(8), e.check_phone(id, &current.serial))
                    .await
                    .map_err(|_| anyhow::anyhow!("已连接，读取设备状态超时，请稍后重新检测"))?
                    .map_err(|_| {
                        anyhow::anyhow!("已连接，读取设备状态失败，请重新检测或检查授权")
                    })?;
            }
        }
        "restart_mirror" => {
            ensure!(
                p.cloud.is_none()
                    && p.running.is_none()
                    && !e.orch.is_reserved(id)
                    && !e.orch.takeover(id).is_held(),
                "请在手机空闲时恢复投屏"
            );
            loop_core::device_events::allowed(&e.store, id)?;
            e.mirrors.stop(&p.serial);
        }
        _ => anyhow::bail!("不支持的设备操作"),
    }
    details(&e.store, id)
}

#[tauri::command]
pub async fn loop_device_health(
    state: tauri::State<'_, crate::commands::AppState>,
    phone_id: String,
    action: String,
    app: Option<String>,
) -> Result<serde_json::Value, String> {
    health(&state.engine, &phone_id, &action, app)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn loop_device_events(
    state: tauri::State<'_, crate::commands::AppState>,
    since: Option<i64>,
    phone_id: Option<String>,
    account_id: Option<String>,
    app: Option<String>,
    kind: Option<String>,
) -> Result<serde_json::Value, String> {
    loop_core::device_events::filtered_page(
        &state.engine.store,
        since,
        phone_id.as_deref(),
        account_id.as_deref(),
        app.as_deref(),
        kind.as_deref(),
    )
    .map_err(|e| format!("{e:#}"))
}

/// Only a local, explicit decision can close an ambiguous receipt. Never enqueue
/// a replacement or claim that the rest of the task completed successfully.
#[tauri::command]
pub fn loop_review_submit(
    state: tauri::State<'_, crate::commands::AppState>,
    phone_id: String,
    run_id: String,
    done: bool,
) -> Result<(), String> {
    review(&state.engine.store, &phone_id, &run_id, done).map_err(|e| format!("{e:#}"))
}

fn review(store: &Store, phone: &str, run: &str, done: bool) -> Result<()> {
    let mut c = store.conn();
    let tx = c.transaction()?;
    let changed=tx.execute("UPDATE run SET error=?3, checkpoint=json_set(checkpoint,'$.reviewed',json_extract(checkpoint,'$.inFlight'))
        WHERE id=?1 AND phone_id=?2 AND status='failed' AND json_extract(checkpoint,'$.inFlight') IS NOT NULL",
        params![run,phone,if done {"用户核实已提交，不再重试"}else{"用户核实未提交，如需继续请重新安排"}])?;
    ensure!(changed == 1, "待核实状态已变化，请重新检查");
    if done {
        tx.execute("INSERT OR IGNORE INTO progress(account_id,skill_id,key,run_id,data)
            SELECT account_id,skill_id,json_extract(checkpoint,'$.inFlight.target'),id,'{}' FROM run
            WHERE id=?1 AND account_id IS NOT NULL AND json_extract(checkpoint,'$.inFlight.target')<>''",[run])?;
    }
    tx.execute("UPDATE commit_log SET status=?2 WHERE run_id=?1 AND id=(SELECT json_extract(checkpoint,'$.inFlight.id') FROM run WHERE id=?1)",
        params![run,if done {"done"} else {"failed"}])?;
    tx.execute(
        "UPDATE run SET checkpoint=json_remove(checkpoint,'$.inFlight') WHERE id=?1",
        [run],
    )?;
    tx.execute(
        "INSERT INTO device_event(kind,phone_id,object_id) VALUES('task.reviewed',?1,?2)",
        [phone, run],
    )?;
    tx.commit()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn review_is_scoped_atomic_and_one_shot() -> Result<()> {
        for submitted in [true, false] {
            let store = Store::memory()?;
            store.conn().execute_batch(r#"INSERT INTO phone(id,name,region,endpoint) VALUES('p','P','cn','adb:test');
              INSERT INTO persona(id,name) VALUES('x','x');
              INSERT INTO account(id,phone_id,persona_id,platform,handle) VALUES('a','p','x','xhs','@a');
              INSERT INTO skill(id,app) VALUES ('xhs.reply_comments','');
              INSERT INTO run(id,phone_id,account_id,skill_id,skill_version,priority,status,checkpoint)
                VALUES('r','p','a','xhs.reply_comments',1,1,'failed','{"inFlight":{"id":"c","target":"comment1","kind":"reply"}}');
              INSERT INTO commit_log(id,run_id,account_id,kind,decision) VALUES('c','r','a','reply','allowed');"#)?;
            assert!(review(&store, "other", "r", submitted).is_err());
            review(&store, "p", "r", submitted)?;
            assert!(review(&store, "p", "r", !submitted).is_err());
            assert_eq!(
                store.conn().query_row(
                    "SELECT count(*) FROM progress WHERE key='comment1'",
                    [],
                    |r| r.get::<_, usize>(0)
                )?,
                submitted as usize
            );
            assert_eq!(
                store
                    .conn()
                    .query_row("SELECT status FROM commit_log", [], |r| r
                        .get::<_, String>(0))?,
                if submitted { "done" } else { "failed" }
            );
        }
        Ok(())
    }
    #[test]
    fn an_endpoint_is_not_a_device() -> Result<()> {
        let s = Store::memory()?;
        loop_core::spaces::add_phone(&s, "usb", "cn", "原手机", None)?;
        let p = view::phones(&s)?.remove(0);
        let key = identity("A12345\r\n1234567890abcdef\r\n").unwrap();
        assert!(identity("unknown\n1234567890abcdef").is_none());
        assert!(identity("A12345\nnull").is_none());
        record(&s, &p, "online", "", Some(&key), "usb")?;
        assert!(record(&s, &p, "online", "", Some("wrong"), "wifi:5555").is_err());
        assert!(record(&s, &p, "online", "", Some(&key), "wifi:5555")?);
        assert!(!record(&s, &p, "offline", "late", None, "usb")?);
        assert_eq!(previous(&s, &key)?.as_deref(), Some("usb"));
        let updated = view::phones(&s)?.remove(0);
        assert_eq!(updated.id, p.id);
        assert_eq!(updated.serial, "wifi:5555");
        assert_eq!(details(&s, &p.id)?["connection"]["state"], "online");
        s.conn()
            .execute("UPDATE phone_link SET mode='paused'", [])?;
        assert!(!record(&s, &updated, "online", "", Some(&key), "usb")?);
        assert!(loop_core::device_events::allowed(&s, &p.id).is_err());
        Ok(())
    }
    #[test]
    fn cloud_recovery_keeps_the_binding_and_deduplicates() -> Result<()> {
        let s = Store::memory()?;
        let id = loop_core::spaces::add_cloud_phone(&s, "A", "cn", "云机")?;
        view::set_phone_serial(&s, &id, "127.0.0.1:1000")?;
        cloud_state(&s, &id, false)?;
        cloud_state(&s, &id, false)?;
        assert!(loop_core::device_events::allowed(&s, &id).is_err());
        view::set_phone_serial(&s, &id, "127.0.0.1:1001")?;
        cloud_state(&s, &id, true)?;
        loop_core::device_events::allowed(&s, &id)?;
        assert_eq!(
            loop_core::device_events::page(&s, None, Some(&id), None, None)?["items"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        Ok(())
    }
}
