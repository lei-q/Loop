use super::*;
use http_body_util::{BodyExt, Full, Limited, StreamBody, combinators::UnsyncBoxBody};
use hyper::{
    Request, Response,
    body::{Bytes, Frame, Incoming},
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use std::{
    collections::HashMap,
    net::{IpAddr, UdpSocket},
    sync::{Arc, LazyLock},
    time::Duration,
};
use tokio_util::sync::CancellationToken;
type Body = UnsyncBoxBody<Bytes, std::io::Error>;
type Reply = Response<Body>;
static SESSIONS: LazyLock<Mutex<HashMap<String, CancellationToken>>> =
    LazyLock::new(Default::default);
struct Session {
    id: String,
    secret: String,
    host: String,
    route: String,
    files: Vec<Job>,
    expires: i64,
    cancel: CancellationToken,
    tokens: Mutex<HashMap<String, u64>>,
}
fn response(status: u16, mime: &str, data: impl Into<Bytes>) -> Reply {
    Response::builder().status(status)
        .header("cache-control","no-store").header("content-type",mime)
        .header("x-content-type-options","nosniff")
        .header("referrer-policy","no-referrer")
        .header("content-security-policy","default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src blob: data:; media-src blob:; frame-ancestors 'none'; base-uri 'none'")
        .body(Full::new(data.into()).map_err(|e|match e{}).boxed_unsync()).unwrap()
}
impl Session {
    fn valid(&self) -> bool {
        !self.cancel.is_cancelled() && now() < self.expires
    }
    fn reserve(&self, token: &str, size: u64) -> Result<()> {
        let mut tokens = self.tokens.lock().unwrap();
        if let Some(old) = tokens.get(token) {
            ensure!(*old == size, "文件已变化");
            return Ok(());
        }
        ensure!(
            tokens.len() < 30 && size <= MAX - tokens.values().sum::<u64>(),
            "额度用完"
        );
        tokens.insert(token.into(), size);
        Ok(())
    }
    async fn handle(self: Arc<Self>, r: Request<Incoming>) -> Result<Reply> {
        ensure!(
            self.valid()
                && r.headers()
                    .get("host")
                    .is_some_and(|h| h == self.host.as_str()),
            "不可用"
        );
        if let Some(origin) = r.headers().get("origin") {
            ensure!(
                origin == format!("http://{}", self.host).as_str(),
                "来源错误"
            )
        }
        let path = r.uri().path().to_owned();
        if r.method() == "GET" && path == "/" {
            return Ok(response(
                200,
                "text/html; charset=utf-8",
                include_str!("guest.html"),
            ));
        }
        // Random file capabilities are disclosed only after the QR secret is presented.
        if r.method() == "GET"
            && let Some(id) = path.strip_prefix("/download/")
        {
            let file = self
                .files
                .iter()
                .find(|f| f.id == id)
                .context("过期")?
                .clone();
            let name = file
                .name
                .bytes()
                .map(|b| format!("%{b:02X}"))
                .collect::<String>();
            let size = file.size;
            self.reserve(id, size)?;
            let stream =
                futures_util::stream::try_unfold((self, file, 0u64), |(s, file, pos)| async move {
                    if pos == file.size {
                        return Ok::<_, std::io::Error>(None);
                    }
                    if !s.valid() {
                        return Err(std::io::Error::other("已撤销"));
                    }
                    let data = chunk(&file, pos).map_err(std::io::Error::other)?;
                    let n = data.len() as u64;
                    Ok(Some((Frame::data(Bytes::from(data)), (s, file, pos + n))))
                });
            return Ok(Response::builder()
                .header("content-type", "application/octet-stream")
                .header("content-length", size)
                .header("cache-control", "no-store")
                .header("x-content-type-options", "nosniff")
                .header(
                    "content-disposition",
                    format!("attachment; filename*=UTF-8''{name}"),
                )
                .body(StreamBody::new(stream).boxed_unsync())?);
        }
        ensure!(
            r.method() == "POST"
                && r.headers()
                    .get("x-loop")
                    .is_some_and(|v| v == self.secret.as_str()),
            "未授权"
        );
        let id = r
            .headers()
            .get("x-id")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_owned();
        let offset = r
            .headers()
            .get("x-offset")
            .and_then(|v| v.to_str().ok()?.parse::<u64>().ok());
        let body = Limited::new(r.into_body(), CHUNK)
            .collect()
            .await
            .map_err(|_| anyhow::anyhow!("过大"))?
            .to_bytes();
        ensure!(self.valid(), "已撤销");
        let owner = format!("guest:{}", self.id);
        let out = match path.as_str() {
            "/thumbnail" => {
                let file = self.files.iter().find(|f| f.id == id).context("未分享")?;
                ensure!(stamp(&file.path)? == file.modified, "文件已变化");
                let image = thumbnail::local(file.path.clone()).await?;
                ensure!(
                    self.valid() && stamp(&file.path)? == file.modified,
                    "已失效"
                );
                image
            }
            "/meta" => {
                json!({"files":self.files.iter().map(Job::public).collect::<Vec<_>>(),"draft":self.route.starts_with("draft:"),"phone":!self.route.is_empty()&&!self.route.starts_with("draft:")})
            }
            "/begin" if self.files.is_empty() => {
                let v: Value = serde_json::from_slice(&body)?;
                let token = text(&v, "token")?;
                let size = number(&v, "size")?;
                self.reserve(token, size)?;
                hub()?
                    .begin(
                        &owner,
                        "局域网扫码",
                        token,
                        text(&v, "name")?,
                        size,
                        &self.route,
                    )?
                    .public()
            }
            "/append" if self.files.is_empty() => hub()?
                .append(&owner, &id, offset.context("位置")?, &body)?
                .public(),
            _ => anyhow::bail!("不可用"),
        };
        Ok(response(200, "application/json", out.to_string()))
    }
}
pub(super) fn revoke(id: &str) {
    if let Some(cancel) = SESSIONS.lock().unwrap().remove(id) {
        cancel.cancel()
    }
}
pub(super) async fn open(route: &str, paths: Vec<PathBuf>) -> Result<Value> {
    let socket = UdpSocket::bind("0.0.0.0:0")?;
    // Route lookup only. No datagram is sent.
    socket.connect("192.0.2.1:80")?;
    let ip = socket.local_addr()?.ip();
    ensure!(
        matches!(ip,IpAddr::V4(v) if v.is_private()),
        "请连接局域网后再试"
    );
    serve(ip, route, paths).await
}
async fn serve(ip: IpAddr, route: &str, paths: Vec<PathBuf>) -> Result<Value> {
    ensure!(
        (route == "download") == !paths.is_empty() && paths.len() <= 30,
        "一次最多分享 30 个文件"
    );
    let files = paths
        .iter()
        .map(|p| outgoing("", "", p))
        .collect::<Result<Vec<_>>>()?;
    ensure!(
        files.iter().map(|j| j.size).sum::<u64>() <= MAX,
        "一次最多 8 GB"
    );
    let listener = tokio::net::TcpListener::bind((ip, 0)).await?;
    let host = listener.local_addr()?.to_string();
    let id = nonce();
    let secret = nonce();
    let url = format!("http://{host}/#{secret}");
    let expires = now() + 600_000;
    let info = json!({"id":id,"url":url,"svg":crate::account::qr_svg(&url)?,"expires":expires});
    let cancel = CancellationToken::new();
    SESSIONS.lock().unwrap().insert(id.clone(), cancel.clone());
    let session = Arc::new(Session {
        id: id.clone(),
        secret,
        host,
        route: if route == "inbox" {
            String::new()
        } else {
            route.into()
        },
        files,
        expires,
        cancel: cancel.clone(),
        tokens: Default::default(),
    });
    tokio::spawn(async move {
        let slots = Arc::new(tokio::sync::Semaphore::new(12));
        let expiry = tokio::time::sleep(Duration::from_secs(600));
        tokio::pin!(expiry);
        loop {
            tokio::select! {
                _=cancel.cancelled()=>break,
                _=&mut expiry=>break,
                result=listener.accept()=>{
                    let Ok((socket,peer))=result else{break};
                    if !matches!(peer.ip(),IpAddr::V4(ip) if ip.is_private()||ip.is_loopback()){continue}
                    let Ok(permit)=slots.clone().try_acquire_owned() else{continue};
                    let s=session.clone();
                    let stop=cancel.clone();
                    tokio::spawn(async move{
                        let _permit=permit;
                        let service=service_fn(move|req|{let s=s.clone();async move{
                            Ok::<_,std::convert::Infallible>(s.handle(req).await.unwrap_or_else(|_|response(403,"text/plain","请求已拒绝")))
                        }});
                        tokio::select!{
                            _=stop.cancelled()=>{},
                            _=tokio::time::sleep(Duration::from_secs(600))=>{},
                            _=hyper::server::conn::http1::Builder::new().max_buf_size(32768).serve_connection(TokioIo::new(socket),service)=>{}
                        }
                    });
                }
            }
        }
        revoke(&id);
        if let Ok(h) = hub() {
            if let Ok(rows) = h.list(Some(&format!("guest:{id}"))) {
                for j in rows {
                    if j.status == "running" {
                        let _ = h.cancel(&j.id, None);
                    }
                }
            }
        }
    });
    Ok(info)
}

#[tokio::test]
async fn qr_scoped_upload_download_and_revocation() -> Result<()> {
    init(std::env::temp_dir().join(nonce()))?;
    let ip = IpAddr::from([127, 0, 0, 1]);
    let start = serve(ip, "draft:thread.a", vec![]).await?;
    let (base, secret) = text(&start, "url")?.split_once("/#").unwrap();
    let _ = rustls::crypto::ring::default_provider().install_default();
    let client = reqwest::Client::builder().no_proxy().build()?;
    let begin = || {
        client
            .post(format!("{base}/begin"))
            .json(&json!({"token":"file","name":"测试.txt","size":4}))
    };
    assert_eq!(begin().send().await?.status(), 403);
    assert_eq!(
        begin()
            .header("x-loop", secret)
            .header("origin", "http://invalid")
            .send()
            .await?
            .status(),
        403
    );
    let row: Value = begin()
        .header("x-loop", secret)
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let id = text(&row, "id")?;
    client
        .post(format!("{base}/append"))
        .header("x-loop", secret)
        .header("x-id", id)
        .header("x-offset", 0)
        .body("demo")
        .send()
        .await?
        .error_for_status()?;
    assert_eq!(hub()?.claim(id)?, "draft:thread.a");
    revoke(text(&start, "id")?);
    assert!(
        !begin()
            .header("x-loop", secret)
            .send()
            .await
            .is_ok_and(|r| r.status().is_success())
    );
    let file = get(&hub()?.db.lock().unwrap(), id, None)?.path;
    let session = serve(ip, "download", vec![file]).await?;
    let (base, secret) = text(&session, "url")?.split_once("/#").unwrap();
    let meta: Value = client
        .post(format!("{base}/meta"))
        .header("x-loop", secret)
        .send()
        .await?
        .json()
        .await?;
    let key = text(&meta["files"][0], "id")?;
    assert_eq!(
        client
            .get(format!("{base}/download/{key}"))
            .send()
            .await?
            .text()
            .await?,
        "demo"
    );
    assert_eq!(
        client
            .post(format!("{base}/begin"))
            .header("x-loop", secret)
            .send()
            .await?
            .status(),
        403
    );
    revoke(text(&session, "id")?);
    Ok(())
}

/// Used by scripts/smoke-guest.py. Only synthetic test files and a loopback listener.
#[tokio::test]
#[ignore]
async fn browser_guest_loopback() -> Result<()> {
    init(std::env::temp_dir().join(nonce()))?;
    let ip = IpAddr::from([127, 0, 0, 1]);
    let upload = serve(ip, "inbox", vec![]).await?;
    println!("UPLOAD {}", text(&upload, "url")?);
    for _ in 0..600 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if let Some(j) = hub()?.list(None)?.into_iter().find(|j| j.status == "done") {
            ensure!(fs::read(&j.path)? == vec![42u8; 640000], "内容不同");
            let image = j.path.with_file_name("样片.png");
            image::RgbImage::from_pixel(48, 64, image::Rgb([20, 50, 180])).save(&image)?;
            let upload_image = serve(ip, "inbox", vec![]).await?;
            println!("IMAGE {}", text(&upload_image, "url")?);
            let download = serve(ip, "download", vec![j.path, image]).await?;
            println!("DOWNLOAD {}", text(&download, "url")?);
            tokio::time::sleep(Duration::from_secs(10)).await;
            revoke(text(&upload, "id")?);
            revoke(text(&upload_image, "id")?);
            revoke(text(&download, "id")?);
            return Ok(());
        }
    }
    anyhow::bail!("未收到文件")
}
