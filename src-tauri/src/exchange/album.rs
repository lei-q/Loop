use super::*;
impl Hub {
    /// A system picker grants only the selected files. Hold thumbnails until a desktop request.
    pub(super) fn offer(&self, who: &Client, v: &Value) -> Result<Value> {
        let poster = v["poster"].as_str().unwrap_or_default();
        ensure!(
            poster.len() <= 150000 && (poster.is_empty() || poster.starts_with("/9j/")),
            "无效封面"
        );
        let size = number(v, "size")?;
        ensure!(size > 0, "不能共享空文件");
        let row = self.begin(
            &who.id,
            &who.name,
            text(v, "token")?,
            text(v, "name")?,
            size,
            "album",
        )?;
        if row.status == "available" {
            let db = self.db.lock().unwrap();
            db.execute(
                "INSERT OR IGNORE INTO album VALUES(?1,?2,?3,?4)",
                params![
                    row.id,
                    poster,
                    number(v, "duration")?,
                    number(v, "modified")?
                ],
            )?;
        }
        Ok(row.public())
    }
    pub(super) fn album(&self, op: &str, v: &Value) -> Result<Value> {
        let device = text(v, "device")?;
        if op != "album" && text(v, "id")?.starts_with("photo-") {
            return super::library::desktop(self, device, text(v, "id")?, op, v);
        }
        let mut result = super::library::entries(device);
        let db = self.db.lock().unwrap();
        if op == "album" {
            let mut stmt=db.prepare("SELECT body,modified FROM jobs JOIN album USING(id) WHERE owner=?1 ORDER BY modified DESC")?;

            for r in stmt.query_map([device], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })? {
                let (body, modified) = r?;
                let job: Job = serde_json::from_str(&body)?;
                result.push(json!({"path":job.id,"name":job.name,"size":job.size,"modified":modified,"kind":loop_device::device::kind_of(&job.name),"dir":false}))
            }
            result.sort_by_key(|e| std::cmp::Reverse(e["modified"].as_u64().unwrap_or_default()));
            return Ok(json!(result));
        }
        let mut job = get(&db, text(v, "id")?, Some(device))?;
        let (data, duration): (String, u64) = db.query_row(
            "SELECT poster,duration FROM album WHERE id=?1",
            [&job.id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        if op == "poster" {
            return Ok(json!([
                if data.is_empty() {
                    String::new()
                } else {
                    format!("data:image/jpeg;base64,{data}")
                },
                duration
            ]));
        }
        ensure!(!job.outgoing, "文件已撤销");
        if job.status == "done" {
            return Ok(json!(job.path));
        }
        ensure!(job.status == "available", "正在接收或已撤销");
        job.status = "running".into();
        job.route = text(v, "route")?.into();
        save(&db, &job)?;
        Ok(Value::Null)
    }
}
#[test]
fn album_needs_explicit_request() -> Result<()> {
    let dir = std::env::temp_dir().join(nonce());
    let h = Hub::new(dir.clone())?;
    let who = Client {
        id: "A".into(),
        name: "平板".into(),
    };
    let offered = h.offer(
        &who,
        &json!({"token":"one","size":2,"name":"照片.jpg","modified":1,"duration":0}),
    )?;
    let id = text(&offered, "id")?;
    assert!(h.append("A", id, 0, b"ab").is_err());
    assert!(
        h.album("request", &json!({"id":id,"device":"B","route":"desktop"}))
            .is_err()
    );
    h.album("request", &json!({"id":id,"device":"A","route":"desktop"}))?;
    h.append("A", id, 0, b"ab")?;
    assert_eq!(h.claim(id)?, "desktop");
    drop(h);
    fs::remove_dir_all(dir)?;
    Ok(())
}
