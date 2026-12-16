//! The 对话 model with its tools, against a copy of a real database:
//!   chat_probe <db copy> "<message>" [skill id…]
//! Runs `bun agent/src/main.ts` (settings from ~/.loop/settings.json), answers its tool calls
//! with `loop_core::assistant` on the copy, prints the answer, steps, changes and the persona.
use loop_core::agent::sidecar::{Host, Sidecar};
use serde_json::{Value, json};
use std::sync::Arc;

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let mut a = std::env::args().skip(1);
    let db = a.next().expect("db copy");
    let text = a.next().expect("message");
    let picked: Vec<String> = a.collect();
    let store = Arc::new(loop_core::Store::open(std::path::Path::new(&db))?);
    let repo = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    let skills_dir = repo.join("skills");
    let (s2, d2) = (store.clone(), skills_dir.clone());
    let host: Host = Arc::new(move |method: String, params: Value| {
        let (s, d) = (s2.clone(), d2.clone());
        Box::pin(async move {
            anyhow::ensure!(method == "tool");
            let name = params["name"].as_str().unwrap_or("").to_string();
            println!("  ⚙ tool {name} {}", params["args"]);
            loop_core::assistant::tool(&s, &d, &name, &params["args"])
        })
    });
    let home = std::env::var("HOME")?;
    let bun = [
        "/opt/homebrew/bin/bun".to_string(),
        format!("{home}/.bun/bin/bun"),
    ]
    .into_iter()
    .find(|p| std::path::Path::new(p).exists())
    .expect("bun");
    let agent = Sidecar::spawn_with_host(
        bun.into(),
        vec![
            repo.join("agent/src/main.ts")
                .to_string_lossy()
                .into_owned(),
        ],
        vec![(
            "LOOP_SETTINGS".into(),
            format!("{home}/.loop/settings.json"),
        )],
        Some(host),
    )
    .await?;
    let accounts: Vec<Value> = loop_core::view::accounts(&store)?
        .into_iter()
        .map(|a| json!({ "id": a.id, "handle": a.handle }))
        .collect();
    let skills: Vec<Value> = loop_core::spaces::skills(&store, &skills_dir, "ops")?
        .into_iter()
        .map(|k| json!({ "id": k.id, "title": k.title }))
        .collect();
    let ai: Vec<loop_core::chat::AiSkill> = loop_core::chat::ai_skills(&skills_dir, true)
        .into_iter()
        .filter(|k| picked.contains(&k.id))
        .collect();
    let req = json!({
        "messages": [{ "role": "user", "text": text }],
        "context": loop_core::chat::context(&store)?, "skills": skills, "accounts": accounts, "aiSkills": ai,
    });
    let t0 = std::time::Instant::now();
    let r = agent.call("chat", req).await?;
    println!(
        "--- {:.1}s · {} · ¥{:.4}",
        t0.elapsed().as_secs_f32(),
        r["model"],
        r["costCny"].as_f64().unwrap_or(0.0)
    );
    println!("{}", r["text"].as_str().unwrap_or(""));
    println!("--- steps {}", r["steps"]);
    println!("--- changes {}", r["changes"]);
    println!("--- action {}", r["action"]);
    Ok(())
}
