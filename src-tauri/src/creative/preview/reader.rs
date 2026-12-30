//! Public documents contain inert text, style spans and numbered image slots.
//! Only the desktop resolves the private slot -> remote URL table.
use super::*;
mod html;
mod posts;
pub(super) use html::extract;
pub(super) use posts::from_x;

fn link_style(url: Url, offset: usize, length: usize) -> Option<Value> {
    (length > 0
        && matches!(url.scheme(), "http" | "https")
        && url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
        && url.as_str().len() <= 8192)
        .then(|| json!({"style":"LINK","href":url.as_str(),"offset":offset,"length":length}))
}

#[derive(Default, Serialize, Deserialize)]
struct Block {
    kind: String,
    text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    image: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    video: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    styles: Vec<Value>,
}

#[derive(Default, Serialize, Deserialize)]
struct Article {
    kind: String,
    title: String,
    author: String,
    blocks: Vec<Block>,
    truncated: bool,
    #[serde(skip)]
    count: usize,
}

impl Article {
    fn new(kind: &str, title: &str, author: &str) -> Self {
        Self {
            kind: kind.into(),
            title: title.trim().chars().take(300).collect(),
            author: author.trim().chars().take(120).collect(),
            ..Default::default()
        }
    }
    fn push(&mut self, kind: &str, text: &str) {
        let text = if kind == "code-block" {
            text.trim_matches('\n')
        } else {
            text.trim()
        };
        if text.trim().is_empty() {
            return;
        }
        if self.blocks.len() >= 1600 || self.count >= 96_000 {
            self.truncated = true;
            return;
        }
        let take = 96_000 - self.count;
        let mut chars = text.chars();
        let part: String = chars.by_ref().take(take).collect();
        self.count += part.chars().count();
        self.truncated |= chars.next().is_some();
        self.blocks.push(Block {
            kind: kind.into(),
            text: part,
            ..Default::default()
        });
    }
    fn photo(&mut self, images: &mut Vec<String>, url: Url, alt: &str) {
        if images.len() >= 80 {
            self.truncated = true;
            return;
        }
        if !matches!(url.scheme(), "http" | "https") || url.as_str().len() > 8192 {
            return;
        }
        self.blocks.push(Block {
            kind: "image".into(),
            text: alt.chars().take(150).collect(),
            image: Some(images.len()),
            ..Default::default()
        });
        images.push(url.to_string());
    }
}

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Reading {
    content: Article,
    quote: Option<Article>,
    images: Vec<String>,
}

fn doc_key(link: &str) -> String {
    format!("reading3-{}", cache::key(link))
}
impl Reading {
    fn valid(&self) -> bool {
        !self.content.blocks.is_empty() || self.quote.is_some()
    }
    pub(super) fn save(&self, cache: &Cache, id: i64, link: &str) {
        if self.valid()
            && let Ok(data) = serde_json::to_string(self)
        {
            cache.put(id, &doc_key(link), &data);
        }
    }
    pub(super) fn public(&self) -> Value {
        let video_hint =
            self.images.iter().any(|url| {
                url.starts_with("https://pbs.twimg.com/") && url.contains("video_thumb/")
            }) && self
                .content
                .blocks
                .iter()
                .chain(self.quote.iter().flat_map(|a| &a.blocks))
                .all(|b| b.video.is_none());
        json!({"content":self.content,"quote":self.quote,"total":self.images.len(),"videoHint":video_hint})
    }
}

async fn load(url: Url) -> Option<Reading> {
    let (url, bytes) = if x::post_id(&url).is_some() {
        (url, vec![])
    } else {
        let (url, false, bytes) = get(url).await.ok()? else {
            return None;
        };
        (url, bytes)
    };
    if let Some(post) = x::post_id(&url) {
        return Some(from_x(&x::tweet(&x::client()?, post).await?));
    }
    tokio::task::spawn_blocking(move || extract(&url, &bytes))
        .await
        .ok()
}

fn saved(cache: &Cache, id: i64, link: &str) -> Option<(Reading, bool)> {
    let (data, legacy) = cache
        .get(id, &doc_key(link))
        .map(|s| (s, false))
        .or_else(|| {
            cache
                .get(id, &format!("reading2-{}", cache::key(link)))
                .map(|s| (s, true))
        })?;
    Some((serde_json::from_str(&data).ok()?, legacy))
}

pub(crate) async fn read(cache: &Cache, id: i64, link: &str, refresh: bool) -> Option<Value> {
    if !refresh && let Some((page, legacy)) = saved(cache, id, link) {
        let mut data = page.public();
        if legacy {
            data["upgradeLinks"] = json!(true);
        }
        return Some(data);
    }
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(3);
    let _permit = SLOTS.acquire().await.ok()?;
    let page = timeout(Duration::from_secs(20), load(Url::parse(link).ok()?))
        .await
        .ok()??;
    if !page.valid() {
        return None;
    }
    page.save(cache, id, link);
    Some(page.public())
}

pub(crate) async fn picture(cache: &Cache, id: i64, link: &str, slot: usize) -> Option<String> {
    let (page, _) = saved(cache, id, link)?;
    let src = page.images.get(slot)?;
    let key = format!("picture-{}", cache::key(src));
    if let Some(data) = cache.get(id, &key) {
        return Some(data);
    }
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let _permit = SLOTS.acquire().await.ok()?;
    let url = Url::parse(src).ok()?;
    let bytes = if url.domain() == Some("pbs.twimg.com")
        && url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
    {
        let response = x::client()?
            .get(url)
            .send()
            .await
            .ok()?
            .error_for_status()
            .ok()?;
        limited(response, true).await.ok()?
    } else {
        let (_, true, data) = timeout(Duration::from_secs(15), get(url))
            .await
            .ok()?
            .ok()?
        else {
            return None;
        };
        data
    };
    let data = tokio::task::spawn_blocking(move || resize(bytes, true))
        .await
        .ok()?
        .ok()?;
    if cache.get(id, &doc_key(link)).is_some() {
        cache.put(id, &key, &data);
    }
    Some(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn creative_reader_cache_retains_slots() {
        let cache = Cache::open(std::path::Path::new(":memory:"));
        let link = "https://example.org/test";
        let page = extract(
            &Url::parse(link).unwrap(),
            br#"<article><p>Before <img src="/one.jpg"/> after</p><h2>Title</h2><pre>  hello
world</pre></article>"#,
        );
        cache.put(
            1,
            &format!("reading2-{}", cache::key(link)),
            &serde_json::to_string(&page).unwrap(),
        );
        assert_eq!(
            read(&cache, 1, link, false).await.unwrap()["upgradeLinks"],
            true
        );
        page.save(&cache, 1, link);
        let data = read(&cache, 1, link, false).await.unwrap();
        assert!(data.get("upgradeLinks").is_none());
        assert_eq!(data["content"]["blocks"][1]["image"], 0);
        assert_eq!(data["content"]["blocks"][2]["text"], "after");
        assert_eq!(data["content"]["blocks"][3]["kind"], "header-two");
        assert!(!data.to_string().contains("one.jpg"));
        let key = format!("picture-{}", cache::key("https://example.org/one.jpg"));
        cache.put(1, &key, "cached");
        assert_eq!(picture(&cache, 1, link, 0).await.as_deref(), Some("cached"));
    }
}
