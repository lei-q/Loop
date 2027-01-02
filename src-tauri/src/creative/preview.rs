//! Resolve public post artwork without credentials. Never hand a remote URL to the WebView.
use super::*;
use anyhow::Context;
use base64::{Engine, engine::general_purpose::STANDARD};
use loop_core::creative::PreviewInfo;
use reqwest::Url;
mod projects;
mod reader;
pub(super) use reader::{picture, read};
mod x;
use std::{
    io::{Cursor, Read},
    net::IpAddr,
};
use tokio::time::timeout;

const PAGE_LIMIT: usize = 1_500_000;
const IMAGE_LIMIT: usize = 8_000_000;

pub(super) async fn worker(store: Arc<Store>, bus: EventBus, core: Gateway, cache: Cache) {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let mut changes = bus.subscribe();
    loop {
        while let Ok(Some((id, links))) = store.pending_idea() {
            let mut info = None;
            let cover = timeout(
                Duration::from_secs(30),
                find(&links, &mut info, Some((&cache, id))),
            )
            .await
            .ok()
            .flatten();
            match core
                .call::<bool>(Command::CachePreview {
                    id,
                    at: now(),
                    cover,
                    info,
                })
                .await
            {
                Ok(_) => {}
                Err(_) => {
                    tokio::time::sleep(Duration::from_secs(10)).await;
                    continue;
                }
            }
        }
        loop {
            match changes.recv().await {
                Ok(e) if e.name != "changed" => continue,
                _ => break,
            }
        }
    }
}

// Block non-public results on every hop, including mapped IPv4, then pin DNS for the request.
fn public(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v) => {
            let [a, b, _, _] = v.octets();
            !(v.is_private()
                || v.is_loopback()
                || v.is_link_local()
                || v.is_documentation()
                || a == 0
                || a >= 224
                || (a == 100 && (64..128).contains(&b))
                || (a == 198 && (18..=19).contains(&b))
                || (a == 192 && (b == 0 || b == 88)))
        }
        IpAddr::V6(v) => {
            let [a, b, ..] = v.segments();
            (0x2000..0x4000).contains(&a)
                && a != 0x2002
                && !(a == 0x2001 && (b < 0x200 || b == 0xdb8))
                && a != 0x3fff
        }
    }
}

fn domain(host: &str, root: &str) -> bool {
    host == root
        || host
            .strip_suffix(root)
            .is_some_and(|prefix| prefix.ends_with('.'))
}

pub(crate) async fn get(url: Url) -> Result<(Url, bool, Vec<u8>)> {
    let (url, response, mime) = response(url, false).await?;
    let image = mime.starts_with("image/") || mime.starts_with("application/octet-stream");
    ensure!(
        image || mime.starts_with("text/html") || mime.starts_with("application/xhtml+xml"),
        "unsupported preview"
    );
    Ok((url, image, limited(response, image).await?))
}

pub(crate) async fn response(mut url: Url, video: bool) -> Result<(Url, reqwest::Response, String)> {
    for _ in 0..5 {
        ensure!(
            matches!(url.scheme(), "http" | "https")
                && url.port().is_none()
                && url.username().is_empty()
                && url.password().is_none(),
            "not a web link"
        );
        let host = url.domain().context("domain required")?;
        ensure!(
            host.contains('.') && !host.trim_end_matches('.').ends_with(".local"),
            "local domain"
        );
        let addrs = tokio::net::lookup_host((host, url.port_or_known_default().unwrap()))
            .await?
            .collect::<Vec<_>>();
        ensure!(
            !addrs.is_empty() && addrs.iter().all(|a| public(a.ip())),
            "private address"
        );
        // The desktop landing page can redirect to a sign-in page with a brand banner.
        let mobile = (video
            && ["douyin.com", "iesdouyin.com"]
                .iter()
                .any(|root| domain(host, root)))
            || ["xhslink.com", "xiaohongshu.com", "xhscdn.com"]
                .iter()
                .any(|root| domain(host, root));
        let builder = reqwest::Client::builder();
        let builder = if !video
            && url.scheme() == "https"
            && matches!(
                host,
                "github.com"
                    | "www.github.com"
                    | "opengraph.githubassets.com"
                    | "raw.githubusercontent.com"
            ) {
            builder
        } else {
            builder.no_proxy()
        };
        let client = builder
            .timeout(Duration::from_secs(if video {300} else {9}))
            .user_agent(if mobile {
                "Mozilla/5.0 (Linux; Android 13; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36 Loop/1.0"
            } else if video {
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Loop/1.0"
            } else { "Loop/1.0 (link preview)" })
            .redirect(reqwest::redirect::Policy::none())
            .resolve_to_addrs(host, &addrs)
            .build()?;
        let request = client.get(url.clone()).header(
            "Accept",
            if video {
                "video/*,text/html,*/*"
            } else {
                "text/html,image/webp,image/jpeg,image/png,image/gif"
            },
        );
        let request = if domain(host, "xhscdn.com") {
            request.header("Referer", "https://www.xiaohongshu.com/")
        } else if video && domain(host, "douyinvod.com") {
            request.header("Referer", "https://www.douyin.com/")
        } else if domain(host, "hdslb.com")
            || (video && (domain(host, "bilivideo.com") || host == "api.bilibili.com"))
        {
            request.header("Referer", "https://www.bilibili.com/")
        } else {
            request
        };
        let response = request.send().await?;
        if response.status().is_redirection() {
            url = url.join(
                response
                    .headers()
                    .get("location")
                    .context("location")?
                    .to_str()?,
            )?;
            continue;
        }
        if video && matches!(response.status().as_u16(), 401 | 403 | 412 | 429 | 451) {
            anyhow::bail!("restricted")
        }
        ensure!(response.status().is_success(), "preview unavailable");
        let mime = response
            .headers()
            .get("content-type")
            .and_then(|s| s.to_str().ok())
            .unwrap_or_default()
            .to_ascii_lowercase();
        return Ok((url, response, mime));
    }
    anyhow::bail!("too many redirects")
}

async fn limited(mut response: reqwest::Response, image: bool) -> Result<Vec<u8>> {
    let limit = if image { IMAGE_LIMIT } else { PAGE_LIMIT };
    let mut bytes = vec![];
    while let Some(chunk) = response.chunk().await? {
        if image {
            ensure!(bytes.len() + chunk.len() <= limit, "large image")
        }
        bytes.extend_from_slice(&chunk[..chunk.len().min(limit - bytes.len())]);
        if bytes.len() == limit && !image {
            break;
        }
    }
    Ok(bytes)
}

fn note_image(base: &Url, value: &str) -> Option<Url> {
    let mut img = base.join(value.trim()).ok()?;
    let host = img.domain()?;
    if !domain(host, "xhscdn.com")
        || !["sns-webpic", "sns-img", "sns-video"]
            .iter()
            .any(|prefix| host.starts_with(prefix))
        || !matches!(img.scheme(), "http" | "https")
    {
        return None;
    }
    img.set_scheme("https").ok()?;
    Some(img)
}

fn note_covers(url: &Url, html: &str, doc: &dom_query::Document) -> Vec<Url> {
    if !["/discovery/item/", "/explore/", "/user/profile/"]
        .iter()
        .any(|path| url.path().starts_with(path))
    {
        return vec![];
    }
    // Read only the first photo from the embedded note, without evaluating page scripts.
    let mut urls = Vec::new();
    if let Some(rest) = html
        .split_once("\"imageList\"")
        .and_then(|(_, s)| s.trim_start().strip_prefix(':'))
        .and_then(|s| s.trim_start().strip_prefix('['))
        && let Some(Ok(photo)) = serde_json::Deserializer::from_str(rest)
            .into_iter::<serde_json::Value>()
            .next()
    {
        for key in ["url", "urlDefault", "urlPre"] {
            if let Some(img) = photo[key].as_str().and_then(|s| note_image(url, s))
                && !urls.contains(&img)
            {
                urls.push(img);
            }
        }
    }
    for (selector, attr) in [
        ("video[poster]", "poster"),
        ("meta[property='og:image']", "content"),
        ("img[src]", "src"),
    ] {
        if let Some(img) = doc
            .select(selector)
            .iter()
            .find_map(|node| note_image(url, &node.attr(attr)?))
            && !urls.contains(&img)
        {
            urls.push(img);
        }
    }
    urls.truncate(4);
    urls
}

fn page_html(bytes: &[u8]) -> String {
    // Bilibili can send gzip even when the client did not request compression.
    let mut decoded = Vec::new();
    let bytes = if bytes.starts_with(&[0x1f, 0x8b]) {
        if flate2::read::GzDecoder::new(bytes)
            .take(PAGE_LIMIT as u64)
            .read_to_end(&mut decoded)
            .is_err()
        {
            return String::new();
        }
        decoded.as_slice()
    } else {
        bytes
    };
    String::from_utf8_lossy(bytes).into_owned()
}

fn metadata(url: &Url, bytes: &[u8], info: &mut Option<PreviewInfo>) -> Vec<Url> {
    let html = page_html(bytes);
    let doc = dom_query::Document::from(html.as_str());
    *info = projects::inspect(url, &doc);
    if url
        .domain()
        .is_some_and(|host| domain(host, "xiaohongshu.com") || domain(host, "xhslink.com"))
    {
        return note_covers(url, &html, &doc);
    }
    let mut urls = vec![];
    for (selector, key) in [
        (
            "meta[property='og:image:secure_url'],meta[property='og:image'],meta[property='og:image:url'],meta[name='og:image']",
            "content",
        ),
        (
            "meta[name='twitter:image'],meta[property='twitter:image'],meta[name='twitter:image:src']",
            "content",
        ),
        (
            "link[rel='image_src'],link[itemprop='thumbnailUrl']",
            "href",
        ),
        (
            "meta[itemprop='image'],meta[itemprop='thumbnailUrl']",
            "content",
        ),
        ("video[poster]", "poster"),
    ] {
        for item in doc.select(selector).iter() {
            if let Some(value) = item.attr(key) {
                let value = value.trim();
                if value.is_empty() {
                    continue;
                }
                if let Ok(img) = url.join(value)
                    && matches!(img.scheme(), "https" | "http")
                    && img != *url
                    && !urls.contains(&img)
                {
                    urls.push(img);
                    if urls.len() == 4 {
                        return urls;
                    }
                }
            }
        }
    }
    urls
}

fn youtube(url: &Url) -> Option<Url> {
    let mut path = url.path_segments()?;
    let id = match url.domain()? {
        "youtu.be" => path.next()?.to_owned(),
        "www.youtube.com" | "m.youtube.com" | "youtube.com" => match path.next()? {
            "watch" => url
                .query_pairs()
                .find(|(key, _)| key == "v")?
                .1
                .into_owned(),
            "shorts" | "embed" | "live" => path.next()?.to_owned(),
            _ => return None,
        },
        _ => return None,
    };
    if id.len() != 11
        || !id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    {
        return None;
    }
    Url::parse(&format!("https://i.ytimg.com/vi/{id}/hqdefault.jpg")).ok()
}

fn thumbnail(bytes: Vec<u8>) -> Result<String> {
    resize(bytes, false)
}
fn resize(bytes: Vec<u8>, reading: bool) -> Result<String> {
    let mut reader = image::ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(96 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode()?;
    ensure!(image.width() >= 120 && image.height() >= 90, "icon");
    for size in if reading { [1600, 1100] } else { [680, 420] } {
        let rgb = image.thumbnail(size, size).into_rgb8();
        let mut out = vec![];
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 80).encode_image(&rgb)?;
        if out.len() < if reading { 1_500_000 } else { 220_000 } {
            return Ok(format!("data:image/jpeg;base64,{}", STANDARD.encode(out)));
        }
    }
    anyhow::bail!("large thumbnail")
}

async fn convert(bytes: Vec<u8>) -> Option<String> {
    tokio::task::spawn_blocking(move || thumbnail(bytes))
        .await
        .ok()?
        .ok()
}

async fn find(
    links: &[String],
    info: &mut Option<PreviewInfo>,
    cache: Option<(&Cache, i64)>,
) -> Option<String> {
    for (index, link) in links.iter().take(3).enumerate() {
        let Ok(url) = Url::parse(link) else { continue };
        let mut other = None;
        let details = if index == 0 { &mut *info } else { &mut other };
        if let Some(id) = x::post_id(&url) {
            if let Some(data) = x::preview(id, details, cache, link).await {
                return Some(data);
            }
            continue;
        }
        if let Some(cover) = youtube(&url)
            && let Ok((_, true, bytes)) = get(cover).await
            && let Some(data) = convert(bytes).await
        {
            return Some(data);
        }
        let Ok((url, image, bytes)) = get(url).await else {
            continue;
        };
        if image {
            if let Some(data) = convert(bytes).await {
                return Some(data);
            }
            continue;
        }
        if let Some(id) = x::post_id(&url) {
            if let Some(data) = x::preview(id, details, cache, link).await {
                return Some(data);
            }
            continue;
        }
        let target = cache.map(|(cache, id)| (cache.clone(), id, link.clone()));
        let (candidates, page_info) = tokio::task::spawn_blocking(move || {
            if let Some((cache, id, link)) = target {
                reader::extract(&url, &bytes).save(&cache, id, &link);
            }
            let mut details = None;
            let candidates = metadata(&url, &bytes, &mut details);
            (candidates, details)
        })
        .await
        .unwrap_or_default();
        *details = page_info;
        for cover in candidates {
            if let Ok((_, true, bytes)) = get(cover).await
                && let Some(data) = convert(bytes).await
            {
                return Some(data);
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    fn metadata(url: &Url, bytes: &[u8]) -> Vec<Url> {
        super::metadata(url, bytes, &mut None)
    }
    #[test]
    fn creative_xhs_note_cover() {
        let url = Url::parse("https://www.xiaohongshu.com/discovery/item/abc").unwrap();
        let html = br#"<meta property="og:image" content="//picasso-static.xiaohongshu.com/banner.png">
            <img src="//sns-avatar-qc.xhscdn.com/user">
            <script>window.__INITIAL_STATE__={"imageList":[{"url":"http:\u002F\u002Fsns-webpic-qc.xhscdn.com\u002Ffirst.jpg"},{"url":"//sns-webpic-qc.xhscdn.com/second"}], "other":undefined}</script>"#;
        let covers = metadata(&url, html);
        assert_eq!(covers.len(), 1);
        assert_eq!(
            covers[0].as_str(),
            "https://sns-webpic-qc.xhscdn.com/first.jpg"
        );
        let fallback =
            br#"<img src="//sns-avatar-qc.xhscdn.com/u"><img src="//sns-img.xhscdn.com/hero">"#;
        assert_eq!(metadata(&url, fallback)[0].path(), "/hero");
        assert!(metadata(&url.join("/login").unwrap(), html).is_empty());
        assert!(metadata(&url, br#"<meta property="og:image" content="//picasso-static.xiaohongshu.com/banner.png">"#).is_empty());
        assert!(note_image(&url, "https://sns-img.xhscdn.com.example.org/u").is_none());
    }

    #[test]
    fn creative_bilibili_compressed_page() {
        use std::io::Write;
        let url = Url::parse("https://www.bilibili.com/video/BV123").unwrap();
        let mut writer = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        writer
            .write_all(
                br#"<meta property="og:image" content="//i0.hdslb.com/bfs/archive/cover.jpg">"#,
            )
            .unwrap();
        let page = writer.finish().unwrap();
        assert_eq!(
            metadata(&url, &page)[0].as_str(),
            "https://i0.hdslb.com/bfs/archive/cover.jpg"
        );
        assert!(metadata(&url, &page[..8]).is_empty());
    }

    #[tokio::test]
    #[ignore = "requires direct access to www.rust-lang.org"]
    async fn creative_live_public_preview() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let data = find(&["https://www.rust-lang.org/".into()], &mut None, None)
            .await
            .expect("public og:image");
        assert!(data.starts_with("data:image/jpeg;base64,"));
    }
    #[test]
    fn creative_public_cover() {
        for ip in [
            "127.0.0.1",
            "169.254.169.254",
            "10.1.2.3",
            "100.66.1.1",
            "::1",
            "::ffff:192.168.0.8",
            "fd00::1",
            "fe80::4",
        ] {
            assert!(!public(ip.parse().unwrap()))
        }
        assert!(public("8.8.8.8".parse().unwrap()));
        let url = Url::parse("https://example.com/post/123").unwrap();
        let urls=metadata(&url,br#"<meta name="twitter:image" content="//img.example.com/second"><meta content="/hero.jpg?a=1&amp;b=2" property="og:image"><video poster="video.jpg"></video>"#);
        assert_eq!(urls[0].as_str(), "https://example.com/hero.jpg?a=1&b=2");
        assert_eq!(urls[1].as_str(), "https://img.example.com/second");
        assert_eq!(urls[2].as_str(), "https://example.com/post/video.jpg");
        assert_eq!(
            youtube(&Url::parse("https://youtube.com/shorts/abcdefghijk").unwrap())
                .unwrap()
                .as_str(),
            "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg"
        );
        let mut png = Cursor::new(Vec::new());
        image::RgbImage::new(600, 400)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        let data = thumbnail(png.into_inner()).unwrap();
        assert!(data.starts_with("data:image/jpeg;base64,"));
        assert!(thumbnail(vec![1, 2, 3]).is_err());
    }
}

mod video;
pub(super) use video::save_video;
