//! Only the public status number is sent to the preview service. Never forward share parameters.
use super::*;

pub(super) fn post_id(url: &Url) -> Option<&str> {
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || !matches!(
            url.domain()?,
            "x.com"
                | "www.x.com"
                | "mobile.x.com"
                | "twitter.com"
                | "www.twitter.com"
                | "mobile.twitter.com"
        )
    {
        return None;
    }
    let mut parts = url.path_segments()?;
    let author = parts.next()?;
    let mut section = parts.next()?;
    if author == "i" && section == "web" {
        section = parts.next()?;
    }
    let id = parts.next()?;
    (matches!(section, "status" | "statuses")
        && (1..=20).contains(&id.len())
        && id.bytes().all(|b| b.is_ascii_digit()))
    .then_some(id)
}

pub(super) fn media(post: &Value) -> Vec<Url> {
    for item in [post, &post["quote"]] {
        let urls = attachments(item);
        if !urls.is_empty() {
            return urls;
        }
    }
    vec![]
}
pub(super) fn attachments(item: &Value) -> Vec<Url> {
    let mut urls = Vec::new();
    let attachments = ["all", "photos", "videos"]
        .iter()
        .flat_map(|key| item["media"][*key].as_array().into_iter().flatten())
        .filter_map(|m| m["thumbnail_url"].as_str().or_else(|| m["url"].as_str()));
    let article = item
        .pointer("/article/cover_media/media_info/original_img_url")
        .and_then(Value::as_str);
    let external = item
        .pointer("/media/external/thumbnail_url")
        .and_then(Value::as_str);
    for src in attachments.chain(article).chain(external) {
        if let Ok(url) = Url::parse(src)
            && url.scheme() == "https"
            && url.domain() == Some("pbs.twimg.com")
            && url.username().is_empty()
            && url.password().is_none()
            && url.port().is_none()
            && !url.path().starts_with("/profile_images/")
            && !urls.contains(&url)
        {
            urls.push(url);
            if urls.len() == 64 {
                break;
            }
        }
    }
    urls
}
fn text_info(s: &str) -> Option<PreviewInfo> {
    let title = s
        .split_whitespace()
        .filter(|s| !s.starts_with("https://t.co/"))
        .collect::<Vec<_>>()
        .join(" ");
    (!title.is_empty()).then(|| PreviewInfo {
        title: title.chars().take(280).collect(),
        ..Default::default()
    })
}

// Honor the system network settings only for these fixed services. No redirects or cookies.
async fn json(client: &reqwest::Client, url: String) -> Option<Value> {
    let res = client.get(url).send().await.ok()?.error_for_status().ok()?;
    serde_json::from_slice(&limited(res, false).await.ok()?).ok()
}

pub(super) fn client() -> Option<reqwest::Client> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(8))
        .user_agent("Loop/1.0 (public link preview)")
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()
}

pub(super) async fn tweet(client: &reqwest::Client, id: &str) -> Option<Value> {
    let mut data = json(client, format!("https://api.fxtwitter.com/status/{id}")).await?;
    let post = data["tweet"].take();
    (post["id"] == id && post["author"]["protected"] != true).then_some(post)
}

pub(super) async fn photo(client: &reqwest::Client, url: Url) -> Option<String> {
    let res = client.get(url).send().await.ok()?.error_for_status().ok()?;
    convert(limited(res, true).await.ok()?).await
}

pub(super) async fn preview(
    id: &str,
    info: &mut Option<PreviewInfo>,
    cache: Option<(&Cache, i64)>,
    link: &str,
) -> Option<String> {
    let client = client()?;
    if let Some(post) = tweet(&client, id).await {
        if let Some((cache, id)) = cache {
            super::reader::from_x(&post).save(cache, id, link);
        }
        *info = ["/text", "/article/title", "/quote/article/title"]
            .into_iter()
            .find_map(|path| text_info(post.pointer(path)?.as_str()?));
        for url in media(&post).into_iter().take(2) {
            if let Some(image) = photo(&client, url).await {
                return Some(image);
            }
        }
    }
    if info.is_none()
        && let Some(data) = json(&client,format!("https://publish.twitter.com/oembed?omit_script=true&url=https://twitter.com/i/status/{id}")).await
        && let Some(html) = data["html"].as_str() {
        let doc = dom_query::Document::from(html);
        *info = text_info(&doc.select("blockquote p").text());
    }
    None
}

#[test]
fn creative_x_public_media() {
    for link in [
        "https://x.com/example/status/123?s=20",
        "https://twitter.com/i/web/status/123/photo/1",
    ] {
        assert_eq!(post_id(&Url::parse(link).unwrap()), Some("123"));
    }
    for link in [
        "https://x.com.evil.org/a/status/123",
        "https://x.com/a/status/foo",
        "https://x.com/a/photo/123",
    ] {
        assert!(post_id(&Url::parse(link).unwrap()).is_none());
    }
    let mut post = json!({"media":{"all":[{"url":"https://pbs.twimg.com/media/a.jpg"}]},
        "quote":{"article":{"cover_media":{"media_info":{"original_img_url":"https://pbs.twimg.com/media/quote.jpg"}}}}});
    assert_eq!(media(&post)[0].path(), "/media/a.jpg");
    post["media"] = json!({"videos":[{"thumbnail_url":"https://pbs.twimg.com/video_thumb.jpg"}]});
    assert_eq!(media(&post)[0].path(), "/video_thumb.jpg");
    post["media"] = json!({"photos":[{"url":"https://other.example/media.jpg"}]});
    assert_eq!(media(&post)[0].path(), "/media/quote.jpg");
    assert_eq!(
        text_info("Hello\nworld https://t.co/abc").unwrap().title,
        "Hello world"
    );
}
