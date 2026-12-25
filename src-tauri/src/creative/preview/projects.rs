use super::*;
use dom_query::Document;

fn repository(url: &Url) -> Option<String> {
    if !matches!(
        url.domain()?,
        "github.com" | "www.github.com" | "raw.githubusercontent.com"
    ) {
        return None;
    }
    let mut parts = url.path_segments()?;
    let owner = parts.next()?;
    let name = parts.next()?.trim_end_matches(".git");
    if matches!(
        owner,
        "orgs"
            | "users"
            | "topics"
            | "features"
            | "marketplace"
            | "settings"
            | "sponsors"
            | "collections"
            | "login"
            | "search"
    ) || ![owner, name].iter().all(|s| {
        !matches!(*s, "" | "." | "..")
            && s.len() <= 100
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    }) {
        return None;
    }
    Some(format!("{owner}/{name}"))
}

pub(super) fn inspect(url: &Url, doc: &Document) -> Option<PreviewInfo> {
    let host = url.domain()?;
    let mut repo = repository(url);
    let path = url.path().to_ascii_lowercase();
    let skill_site = ["skills.sh", "clawhub.ai", "skillsmp.com", "skillhub.cn"]
        .iter()
        .any(|h| domain(host, h));
    let visible = doc
        .select("article,main,p,button,code,h1,h2,a")
        .text()
        .to_ascii_lowercase();
    let skill = (skill_site && path.trim_matches('/').contains('/'))
        || path.ends_with("/skill.md")
        || (repo.is_some()
            && (path.contains("/skills/")
                || doc
                    .select("a[href='/topics/agent-skills'],a[href='/topics/claude-skills']")
                    .exists()))
        || visible.contains("npx skills add")
        || visible.contains("skill.md");
    if repo.is_none() && skill && !domain(host, "github.com") {
        repo = doc
            .select("a[href]")
            .iter()
            .find_map(|a| repository(&Url::parse(&a.attr("href")?).ok()?));
    }
    let title = doc
        .select("meta[property='og:title']")
        .attr("content")
        .map(|t| t.to_string())
        .unwrap_or_else(|| doc.select("title").text().to_string());
    let title = title.split_whitespace().collect::<Vec<_>>().join(" ");
    let title = if let Some(name) = &repo
        && domain(host, "github.com")
    {
        name.to_owned()
    } else if matches!(
        title.as_str(),
        "X" | "视频号" | "小红书" | "Sign in to GitHub · GitHub"
    ) {
        String::new()
    } else {
        title.chars().take(180).collect()
    };
    if title.is_empty() && repo.is_none() && !skill {
        return None;
    }
    Some(PreviewInfo {
        title,
        skill,
        repository: repo,
    })
}

#[test]
fn creative_recognizes_projects() {
    let inspect_page =
        |url: &str, html: &str| inspect(&Url::parse(url).unwrap(), &Document::from(html)).unwrap();
    let plain = inspect_page(
        "https://github.com/org/repo.git?x=1",
        "<title>Project</title>",
    );
    assert_eq!(plain.title, "org/repo");
    assert!(!plain.skill);
    let skill = inspect_page(
        "https://github.com/org/project",
        "<article>See skills/demo/SKILL.md</article>",
    );
    assert!(skill.skill);
    let page = inspect_page(
        "https://example.org/tool",
        r#"<title>Studio</title><p>Claude Code SKILL.md</p><a href="https://github.com/a/b">Repo</a>"#,
    );
    assert_eq!(page.repository.as_deref(), Some("a/b"));
    assert!(page.skill);
    assert!(inspect_page("https://skills.sh/org/repo/demo", "<title>Demo</title>").skill);
    assert!(repository(&Url::parse("https://github.com/topics/test").unwrap()).is_none());
}
