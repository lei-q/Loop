use super::*;

// Only opt-in playback may contact X's public video CDN. Never use an
// arbitrary player URL or embed HTML supplied by a preview provider.
fn mp4(value: &Value) -> Option<String> {
    let u = Url::parse(value["url"].as_str()?).ok()?;
    (u.scheme() == "https"
        && u.domain() == Some("video.twimg.com")
        && u.username().is_empty()
        && u.password().is_none()
        && u.port().is_none()
        && u.path().ends_with(".mp4")
        && u.as_str().len() <= 4096)
        .then(|| u.to_string())
}

fn video(media: &Value) -> Option<String> {
    media["variants"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| {
            Some((
                v["bit_rate"]
                    .as_u64()
                    .or_else(|| v["bitrate"].as_u64())
                    .unwrap_or(0),
                mp4(v)?,
            ))
        })
        .min_by_key(|(rate, _)| rate.abs_diff(2_000_000))
        .map(|(_, url)| url)
        .or_else(|| mp4(media))
}

fn media_url(media: &Value) -> Option<Url> {
    let url = Url::parse(
        media
            .pointer("/media_info/original_img_url")
            .or_else(|| media.pointer("/media_info/preview_image/original_img_url"))?
            .as_str()?,
    )
    .ok()?;
    (url.domain() == Some("pbs.twimg.com") && url.scheme() == "https").then_some(url)
}
fn entity<'a>(article: &'a Value, range: &Value) -> Option<&'a Value> {
    let key = range["key"].to_string().trim_matches('"').to_owned();
    let map = &article["content"]["entityMap"];
    if let Some(entries) = map.as_array() {
        entries
            .iter()
            .find(|e| e["key"] == key || e["key"] == range["key"])
            .map(|e| &e["value"])
    } else {
        map.get(&key)
    }
}
fn atomic(block: &Value, article: &Value, a: &mut Article, images: &mut Vec<String>) {
    let before = a.blocks.len();
    for range in block["entityRanges"].as_array().into_iter().flatten() {
        let Some(entity) = entity(article, range) else {
            continue;
        };
        let data = &entity["data"];
        match entity["type"].as_str() {
            Some("DIVIDER") => a.push("divider", "—"),
            Some("MARKDOWN") => {
                if let Some(raw) = data["markdown"].as_str() {
                    let text = raw.trim();
                    if text.starts_with("```")
                        && text.ends_with("```")
                        && let Some((_, code)) = text.split_once('\n')
                    {
                        a.push("code-block", code.trim_end_matches("```"));
                    } else {
                        a.push("unstyled", text);
                    }
                }
            }
            Some("TWEET") => {
                if let Some(id) = data["tweetId"]
                    .as_str()
                    .filter(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()))
                {
                    a.push("tweet", id);
                }
            }
            _ => {}
        }
        for item in entity["data"]["mediaItems"]
            .as_array()
            .into_iter()
            .flatten()
        {
            let Some(id) = item["mediaId"].as_str() else {
                continue;
            };
            if let Some(media) = article["media_entities"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|m| m["media_id"] == id)
                && let Some(src) = media_url(media)
            {
                let index = a.blocks.len();
                a.photo(images, src, "文章插图");
                if let Some(block) = a.blocks.get_mut(index) {
                    block.video = video(&media["media_info"]);
                }
            }
        }
    }
    if a.blocks.len() == before {
        a.push("missing", "此处的媒体未公开提供预览");
    }
}
fn post(p: &Value, images: &mut Vec<String>) -> Option<Article> {
    if p.is_null() || p["author"]["protected"] == true {
        return None;
    }
    let data = &p["article"];
    let author = p["author"]["name"].as_str().unwrap_or_default();
    let title = data["title"].as_str().unwrap_or_default();
    let mut a = Article::new("X 帖子", title, author);
    if !data.is_null() {
        a.kind = "X 文章".into();
        if let Some(url) = media_url(&data["cover_media"]) {
            a.photo(images, url, "文章封面");
        }
        if let Some(blocks) = data["content"]["blocks"]
            .as_array()
            .filter(|v| !v.is_empty())
        {
            for b in blocks {
                let kind = b["type"].as_str().unwrap_or("unstyled");
                if kind == "atomic" {
                    atomic(b, data, &mut a, images);
                    continue;
                }
                let text = b["text"].as_str().unwrap_or_default();
                if text.trim().is_empty() {
                    continue;
                }
                a.push(kind, text);
                if a.truncated {
                    break;
                }
                if let Some(last) = a.blocks.last_mut() {
                    last.styles=b["inlineStyleRanges"].as_array().into_iter().flatten().take(128)
                        .map(|r|json!({"offset":r["offset"],"length":r["length"],"style":r["style"]})).collect();
                    let leading = text[..text.len() - text.trim_start().len()]
                        .encode_utf16()
                        .count();
                    for r in b["entityRanges"].as_array().into_iter().flatten().take(128) {
                        if let Some(e) = entity(data, r)
                            && e["type"] == "LINK"
                            && let Some(raw) = e["data"]["url"]
                                .as_str()
                                .or_else(|| e["data"]["href"].as_str())
                            && let Ok(url) = Url::parse(raw)
                            && let Some(offset) = r["offset"].as_u64()
                            && let Some(length) = r["length"].as_u64()
                            && let Some(link) = link_style(
                                url,
                                (offset as usize).saturating_sub(leading),
                                length as usize,
                            )
                        {
                            last.styles.push(link);
                        }
                    }
                }
            }
        } else {
            a.kind = "文章摘要".into();
            a.push(
                "unstyled",
                data["preview_text"].as_str().unwrap_or_default(),
            );
        }
    } else {
        a.push("unstyled", p["text"].as_str().unwrap_or_default());
        for url in x::attachments(p) {
            let video = ["all", "videos"]
                .iter()
                .flat_map(|k| p["media"][*k].as_array().into_iter().flatten())
                .filter(|m| m["thumbnail_url"].as_str() == Some(url.as_str()))
                .find_map(video);
            let index = a.blocks.len();
            a.photo(images, url, "帖子配图");
            if let Some(block) = a.blocks.get_mut(index) {
                block.video = video;
            }
        }
    }
    (!a.blocks.is_empty() || !a.title.is_empty()).then_some(a)
}

pub(crate) fn from_x(tweet: &Value) -> Reading {
    let mut images = vec![];
    let content = post(tweet, &mut images).unwrap_or_default();
    let quote = post(&tweet["quote"], &mut images);
    Reading {
        content,
        quote,
        images,
    }
}

#[test]
fn creative_x_inline_link() {
    let r = from_x(
        &json!({"article":{"content":{"blocks":[{"text":" Go now","entityRanges":[{"offset":4,"length":3,"key":2}]}],
        "entityMap":[{"key":"2","value":{"type":"LINK","data":{"url":"https://example.org/a"}}}]}}}),
    );
    assert_eq!(
        r.content.blocks[0].styles[0],
        json!({"style":"LINK","href":"https://example.org/a","offset":3,"length":3})
    );
}

#[test]
fn creative_video_is_bound_to_its_own_thumbnail() {
    let article = json!({"content":{"blocks":[{"type":"atomic","entityRanges":[{"key":0}]}],
    "entityMap":{"0":{"data":{"mediaItems":[{"mediaId":"v"}]}}}},
    "media_entities":[{"media_id":"v","media_info":{
        "preview_image":{"original_img_url":"https://pbs.twimg.com/amplify_video_thumb/cover.jpg"},
        "variants":[{"url":"https://video.twimg.com/full.mp4","bit_rate":9000000},
                    {"url":"https://video.twimg.com/review.mp4","bit_rate":2100000}]
    }}]});
    let page = from_x(&json!({"article":article})).public();
    assert_eq!(
        page["content"]["blocks"][0]["video"],
        "https://video.twimg.com/review.mp4"
    );
    assert_eq!(page["videoHint"], false);
    let r = from_x(
        &json!({"media":{"all":[{"url":"https://pbs.twimg.com/image.jpg"},
        {"thumbnail_url":"https://pbs.twimg.com/thumb.jpg","url":"https://video.twimg.com/test.mp4"}]}}),
    );
    assert!(r.content.blocks[0].video.is_none());
    assert_eq!(
        r.content.blocks[1].video.as_deref(),
        Some("https://video.twimg.com/test.mp4")
    );
    assert!(video(&json!({"url":"https://other.test/m.mp4"})).is_none());
    assert!(video(&json!({"url":"https://video.twimg.com/a.m3u8"})).is_none());
}

#[test]
fn creative_x_code_and_dividers_keep_their_positions() {
    let article = json!({"content":{"blocks":[
        {"type":"atomic","entityRanges":[{"key":0}]},
        {"type":"atomic","entityRanges":[{"key":1}]},
        {"type":"ordered-list-item","text":"Done"}
    ],"entityMap":{"0":{"type":"MARKDOWN","data":{"markdown":"```js\nlet a = 1;\n```"}},"1":{"type":"DIVIDER"}}}});
    let r = from_x(&json!({"article":article}));
    let b = r.content.blocks;
    assert_eq!(b[0].kind, "code-block");
    assert_eq!(b[0].text, "let a = 1;");
    assert_eq!(b[1].kind, "divider");
    assert_eq!(b[2].kind, "ordered-list-item");
}

#[test]
fn creative_x_article_positions_use_entity_keys() {
    let photos: Vec<_> = (0..12)
        .map(|id| json!({"url":format!("https://pbs.twimg.com/media/{id}")}))
        .collect();
    let r = from_x(
        &json!({"text":"Original","media":{"all":photos},"quote":{"article":{
            "title":"Article","content":{"blocks":[{"type":"header-two","text":"Title"},{"type":"atomic","entityRanges":[{"key":2}]},{"text":"After"}],
            "entityMap":[{"key":"8","value":{}},{"key":"2","value":{"data":{"mediaItems":[{"mediaId":"11"}]}}}]},
            "media_entities":[{"media_id":"11","media_info":{"original_img_url":"https://pbs.twimg.com/media/quote.jpg"}}]
        }}}),
    );
    assert_eq!(r.content.blocks.len(), 13);
    let quote = r.quote.unwrap();
    assert_eq!(quote.blocks[1].image, Some(12));
    assert_eq!(r.images[12], "https://pbs.twimg.com/media/quote.jpg");
    assert_eq!(quote.blocks[2].text, "After");
}
