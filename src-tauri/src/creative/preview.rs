//! Resolve public post artwork without credentials. Never hand a remote URL to the WebView.
use super::*;
use anyhow::Context;
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::Url;
use std::{io::Cursor, net::IpAddr};
use tokio::time::timeout;

const PAGE_LIMIT: usize = 1_500_000;
const IMAGE_LIMIT: usize = 8_000_000;

pub(super) async fn worker(store: Arc<Store>, bus: EventBus, core: Gateway) {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let mut changes = bus.subscribe();
    loop {
        while let Ok(Some((id, links))) = store.pending_idea() {
            let cover = timeout(Duration::from_secs(30), find(&links))
                .await
                .ok()
                .flatten();
            match core
                .call::<bool>(Command::CachePreview {
                    id,
                    at: now(),
                    cover,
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

async fn get(mut url: Url) -> Result<(Url, bool, Vec<u8>)> {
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
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(9))
            .no_proxy()
            .user_agent("Loop/1.0 (link preview)")
            .redirect(reqwest::redirect::Policy::none())
            .resolve_to_addrs(host, &addrs)
            .build()?;
        let mut response = client
            .get(url.clone())
            .header(
                "Accept",
                "text/html,image/webp,image/jpeg,image/png,image/gif",
            )
            .send()
            .await?;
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
        ensure!(response.status().is_success(), "preview unavailable");
        let mime = response
            .headers()
            .get("content-type")
            .and_then(|s| s.to_str().ok())
            .unwrap_or_default()
            .to_ascii_lowercase();
        let image = mime.starts_with("image/") || mime.starts_with("application/octet-stream");
        ensure!(
            image || mime.starts_with("text/html") || mime.starts_with("application/xhtml+xml"),
            "unsupported preview"
        );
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
        return Ok((url, image, bytes));
    }
    anyhow::bail!("too many redirects")
}

fn metadata(url: &Url, bytes: &[u8]) -> Vec<Url> {
    let doc = dom_query::Document::from(String::from_utf8_lossy(bytes).as_ref());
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
    let mut reader = image::ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(96 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode()?;
    ensure!(image.width() >= 120 && image.height() >= 90, "icon");
    for size in [680, 420] {
        let rgb = image.thumbnail(size, size).into_rgb8();
        let mut out = vec![];
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 80).encode_image(&rgb)?;
        if out.len() < 220_000 {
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

async fn find(links: &[String]) -> Option<String> {
    for link in links.iter().take(3) {
        let Ok(url) = Url::parse(link) else { continue };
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
        let candidates = tokio::task::spawn_blocking(move || metadata(&url, &bytes))
            .await
            .unwrap_or_default();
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
    #[tokio::test]
    #[ignore = "requires direct access to www.rust-lang.org"]
    async fn creative_live_public_preview() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        let data = find(&["https://www.rust-lang.org/".into()])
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
