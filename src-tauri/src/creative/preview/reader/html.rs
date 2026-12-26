use super::*;
use dom_query::{Document, NodeRef};

struct Flow<'a> {
    base: &'a Url,
    article: &'a mut Article,
    images: &'a mut Vec<String>,
    text: String,
    kind: &'static str,
    ordered: bool,
    styles: Vec<Value>,
}
impl Flow<'_> {
    fn flush(&mut self) {
        if !self.text.trim().is_empty() {
            self.article.push(self.kind, &self.text);
            if let Some(b) = self.article.blocks.last_mut() {
                b.styles = std::mem::take(&mut self.styles);
            }
        }
        self.styles.clear();
        self.text.clear();
    }
    fn visit(&mut self, node: NodeRef<'_>, depth: usize) {
        if depth > 80 || self.article.truncated {
            return;
        }
        if node.is_text() {
            let text = node.text();
            for c in text.chars() {
                if c.is_whitespace() {
                    if !self.text.is_empty() && !self.text.ends_with([' ', '\n']) {
                        self.text.push(' ');
                    }
                } else {
                    self.text.push(c);
                }
            }
            return;
        }
        let name = node.node_name().unwrap_or_default();
        let tag = name.as_ref();
        let (old, ordered) = (self.kind, self.ordered);
        let block = match tag {
            "img" => {
                let src = node.attr("data-src").or_else(|| node.attr("src"));
                if let Some(url) = src.and_then(|src| self.base.join(&src).ok())
                    && !url.path().ends_with(".svg")
                    && !url.host_str().is_some_and(|h| h == "img.shields.io")
                {
                    self.flush();
                    self.article
                        .photo(self.images, url, &node.attr("alt").unwrap_or_default());
                }
                return;
            }
            "br" => {
                self.text.push('\n');
                return;
            }
            "pre" => {
                self.flush();
                self.article.push("code-block", &node.text());
                return;
            }
            "ol" | "ul" => {
                self.ordered = tag == "ol";
                Some("unstyled")
            }
            "li" => Some(if ordered {
                "ordered-list-item"
            } else {
                "unordered-list-item"
            }),
            "h1" => Some("header-one"),
            "h2" => Some("header-two"),
            "h3" | "h4" | "h5" | "h6" => Some("header-three"),
            "blockquote" => Some("blockquote"),
            "p" | "div" | "section" | "figcaption" | "tr" => Some(old),
            "script" | "style" | "nav" | "button" | "svg" | "video" | "iframe" | "form"
            | "noscript" | "footer" => return,
            _ => None,
        };
        if let Some(kind) = block {
            self.flush();
            self.kind = kind;
        }
        let style = match tag {
            "strong" | "b" => Some("BOLD"),
            "em" | "i" => Some("ITALIC"),
            "code" => Some("CODE"),
            _ => None,
        };
        let href = (tag == "a")
            .then(|| node.attr("href"))
            .flatten()
            .filter(|s| !s.trim().is_empty() && !s.starts_with('#'))
            .and_then(|s| self.base.join(s.trim()).ok());
        let start = (style.is_some() || href.is_some()).then(|| self.text.encode_utf16().count());
        for child in node.children() {
            self.visit(child, depth + 1);
        }
        if let Some(offset) = start {
            let len = self.text.encode_utf16().count().saturating_sub(offset);
            if len > 0 && self.styles.len() < 128 {
                if let Some(link) = href.and_then(|url| link_style(url, offset, len)) {
                    self.styles.push(link);
                } else if let Some(style) = style {
                    self.styles
                        .push(json!({"style":style,"offset":offset,"length":len}));
                }
            }
        }
        if block.is_some() {
            self.flush();
            self.kind = old;
            self.ordered = ordered;
        }
    }
}

pub(crate) fn extract(url: &Url, bytes: &[u8]) -> Reading {
    let html = page_html(bytes);
    let doc = Document::from(html.as_str());
    let host = url.domain().unwrap_or_default();
    let meta = |selector: &str| {
        doc.select(selector)
            .attr("content")
            .map(|v| v.to_string())
            .unwrap_or_default()
    };
    let mut title = meta("meta[property='og:title']");
    if title.is_empty() {
        title = doc.select("title").text().to_string();
    }
    let mut content = Article::new("页面摘要", &title, &meta("meta[name='author']"));
    let mut images = vec![];
    doc.select("[hidden], script, style, noscript, nav, form, footer")
        .remove();
    if domain(host, "xiaohongshu.com") {
        if !url.path().starts_with("/discovery/item/") && !url.path().starts_with("/explore/") {
            return Default::default();
        }
        if let Some(rest) = html
            .split_once("\"imageList\"")
            .and_then(|(_, s)| s.trim_start().strip_prefix(':'))
            && let Some(Ok(list)) = serde_json::Deserializer::from_str(rest)
                .into_iter::<Vec<Value>>()
                .next()
        {
            for entry in list {
                if let Some(img) = ["url", "urlDefault", "urlPre"]
                    .iter()
                    .find_map(|key| note_image(url, entry[*key].as_str()?))
                {
                    content.photo(&mut images, img, "笔记图片");
                }
            }
        }
    }
    let selector = if domain(host, "xiaohongshu.com") {
        "#detail-desc,.note-text,.note-desc,.note-content .desc"
    } else if domain(host, "bilibili.com") {
        ".desc-info-text"
    } else if doc.select("article").exists() {
        "article"
    } else {
        "main"
    };
    if let Some(root) = doc.select(selector).nodes().first() {
        content.kind = if domain(host, "xiaohongshu.com") {
            "小红书笔记"
        } else if domain(host, "bilibili.com") {
            "视频简介"
        } else if domain(host, "github.com") {
            "GitHub 项目介绍"
        } else if selector == "article" {
            "文章正文"
        } else {
            "网页摘录"
        }
        .into();
        let mut flow = Flow {
            base: url,
            article: &mut content,
            images: &mut images,
            text: String::new(),
            kind: "unstyled",
            ordered: false,
            styles: vec![],
        };
        flow.visit(*root, 0);
        flow.flush();
    }
    if !content.blocks.iter().any(|b| b.image.is_none()) {
        content.kind = "页面摘要".into();
        content.push(
            "unstyled",
            &meta("meta[property='og:description'],meta[name='description']"),
        );
    }
    Reading {
        content,
        quote: None,
        images,
    }
}

#[test]
fn creative_links_keep_anchor_offsets_and_resolve_relative_targets() {
    let r = extract(&Url::parse("https://example.org/docs/a").unwrap(),
        r#"<article>🌟 <a href="../go?q=1&amp;n=2"><b>点这里</b></a><a href="javascript:alert(1)">禁止</a></article>"#.as_bytes());
    let b = &r.content.blocks[0];
    assert_eq!(b.text, "🌟 点这里禁止");
    assert_eq!(b.styles.len(), 2);
    assert_eq!(
        b.styles[1],
        json!({"style":"LINK","offset":3,"length":3,"href":"https://example.org/go?q=1&n=2"})
    );
}
