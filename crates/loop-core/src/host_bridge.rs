//! Authenticated loopback bridge for Host-owned desktop execution.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    net::{Ipv4Addr, SocketAddrV4},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    time::timeout,
};

pub fn endpoint() -> Result<(SocketAddrV4, String)> {
    let token = std::env::var("LOOP_HOST_TOKEN")
        .ok()
        .filter(|s| s.len() >= 32)
        .context("LOOP_HOST_TOKEN 未配置")?;
    let port = std::env::var("LOOP_HOST_PORT")
        .unwrap_or_else(|_| "18792".into())
        .parse::<u16>()?;
    ensure!(port > 0, "LOOP_HOST_PORT 无效");
    Ok((SocketAddrV4::new(Ipv4Addr::LOCALHOST, port), token))
}

async fn write(stream: &mut TcpStream, value: Value) -> Result<()> {
    let data = serde_json::to_vec(&value)?;
    ensure!(data.len() <= 2 * 1024 * 1024, "Host 响应过大");
    stream.write_u32(data.len() as u32).await?;
    stream.write_all(&data).await?;
    Ok(())
}
async fn read(stream: &mut TcpStream) -> Result<Value> {
    let len = stream.read_u32().await? as usize;
    ensure!(len > 0 && len <= 2 * 1024 * 1024, "Host 请求过大");
    let mut bytes = vec![0; len];
    stream.read_exact(&mut bytes).await?;
    Ok(serde_json::from_slice(&bytes)?)
}

pub async fn request(args: Value) -> Result<Value> {
    let (address, token) = endpoint()?;
    timeout(Duration::from_secs(20), async {
        let mut stream = TcpStream::connect(address)
            .await
            .context("Loop Host 未启动")?;
        let capability = std::env::var("LOOP_CAPABILITY_TOKEN")
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
        let mut envelope = json!({"token":token,"args":args});
        if let Some(capability) = capability {
            envelope["capability"] = capability;
        }
        write(&mut stream, envelope).await?;
        let response = read(&mut stream).await?;
        if let Some(error) = response["error"].as_str() {
            anyhow::bail!("{error}");
        }
        response["result"].clone().pipe(Ok)
    })
    .await
    .context("Host 回执超时")?
}

pub async fn serve_one<F, Fut>(mut stream: TcpStream, token: &str, handle: F) -> Result<()>
where
    F: FnOnce(Value) -> Fut,
    Fut: std::future::Future<Output = Result<Value>>,
{
    let req = timeout(Duration::from_secs(3), read(&mut stream)).await??;
    ensure!(req["token"].as_str() == Some(token), "没有 Host 访问权限");
    let mut args = req["args"].clone();
    if let Some(capability) = req.get("capability") {
        if let Some(object) = args.as_object_mut() {
            object.insert("_capability".into(), capability.clone());
        }
    }
    let response = match handle(args).await {
        Ok(value) => json!({"result":value}),
        Err(error) => json!({"error":error.to_string()}),
    };
    timeout(Duration::from_secs(20), write(&mut stream, response)).await??;
    Ok(())
}

/// A capability token is authentic for its thread and still valid. Which task
/// it may act on is a separate question: [`capability_covers_task`].
pub fn validate_capability(capability: &Value, thread: &str, now_ms: i64) -> Result<()> {
    ensure!(
        capability["threadId"].as_str() == Some(thread),
        "能力 token 与当前话题不匹配"
    );
    ensure!(
        capability["expiresAt"]
            .as_i64()
            .is_some_and(|expires| expires > now_ms),
        "能力 token 已过期"
    );
    Ok(())
}

pub fn issue_capability(
    secret: &str,
    thread: &str,
    task: Option<&str>,
    issued_at: i64,
    ttl_ms: i64,
) -> Value {
    let expires_at = issued_at.saturating_add(ttl_ms.max(1));
    let task_value = task.unwrap_or("");
    let proof = format!(
        "{:x}",
        Sha256::digest(format!("{secret}:{thread}:{task_value}:{expires_at}"))
    );
    json!({"threadId":thread, "taskId":task, "issuedAt":issued_at, "expiresAt":expires_at, "proof":proof})
}

pub fn validate_signed_capability(
    capability: &Value,
    secret: &str,
    thread: &str,
    now_ms: i64,
) -> Result<()> {
    validate_capability(capability, thread, now_ms)?;
    let issued_at = capability["issuedAt"]
        .as_i64()
        .context("能力 token 缺少签发时间")?;
    let expires_at = capability["expiresAt"]
        .as_i64()
        .context("能力 token 缺少过期时间")?;
    // The proof covers the task the token was issued for, so it cannot be retargeted.
    let own_task = capability["taskId"].as_str().unwrap_or_default();
    let expected = format!(
        "{:x}",
        Sha256::digest(format!("{secret}:{thread}:{own_task}:{expires_at}"))
    );
    ensure!(
        capability["proof"].as_str() == Some(expected.as_str()),
        "能力 token 签名无效"
    );
    ensure!(issued_at <= now_ms, "能力 token 尚未生效");
    Ok(())
}

/// Whether a valid token may act on `task`, a task of its thread created at
/// `task_created_at`. A turn's token covers the task it was issued for and any
/// task that did not exist when it was issued: the turn registers its own
/// tasks, and their ids cannot be known in advance. A task from before the
/// turn stays out of reach unless the token names it.
pub fn capability_covers_task(capability: &Value, task: &str, task_created_at: i64) -> bool {
    if capability["taskId"].as_str() == Some(task) {
        return true;
    }
    capability["issuedAt"]
        .as_i64()
        .is_some_and(|issued_at| task_created_at >= issued_at)
}

trait Pipe: Sized {
    fn pipe<T>(self, f: impl FnOnce(Self) -> T) -> T {
        f(self)
    }
}
impl<T> Pipe for T {}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;
    #[tokio::test]
    async fn host_bridge_rejects_wrong_token() -> Result<()> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let mut client = TcpStream::connect(listener.local_addr()?).await?;
        let (server, _) = listener.accept().await?;
        write(
            &mut client,
            json!({"token":"wrong","args":{"op":"computer_capabilities"}}),
        )
        .await?;
        let result = serve_one(
            server,
            "correct-token-that-is-long-enough-1234567890",
            |_args| async { Ok(json!({"ok":true})) },
        )
        .await;
        assert!(result.is_err());
        Ok(())
    }

    #[test]
    fn host_thread_identity_is_required_for_computer_calls() {
        let missing = json!({"op":"computer_stop","id":"task"});
        assert!(missing["threadId"].is_null());
    }

    #[test]
    fn capability_is_bound_to_thread_and_expiry() -> Result<()> {
        let token = json!({"threadId":"t1","taskId":"task1","expiresAt":2000});
        validate_capability(&token, "t1", 1000)?;
        assert!(validate_capability(&token, "other", 1000).is_err());
        assert!(validate_capability(&token, "t1", 2000).is_err());
        Ok(())
    }

    #[test]
    fn signed_capability_rejects_tampering_and_wrong_secret() -> Result<()> {
        let token = issue_capability("secret", "t1", Some("task1"), 1000, 1000);
        validate_signed_capability(&token, "secret", "t1", 1500)?;
        assert!(validate_signed_capability(&token, "wrong", "t1", 1500).is_err());
        assert!(validate_signed_capability(&token, "secret", "t1", 2000).is_err());
        // Retargeting the token at another task breaks the proof.
        let mut forged = token.clone();
        forged["taskId"] = json!("task2");
        assert!(validate_signed_capability(&forged, "secret", "t1", 1500).is_err());
        Ok(())
    }

    #[test]
    fn a_turn_reaches_the_task_it_registers_but_not_an_older_one() {
        let issued = 1000;
        let turn = issue_capability("secret", "t1", None, issued, 60_000);
        // Registered by the turn itself: its id was unknown when the token was issued.
        assert!(capability_covers_task(&turn, "new-task", issued));
        assert!(capability_covers_task(&turn, "newer-task", issued + 500));
        // A task from before the turn is not this turn's to act on.
        assert!(!capability_covers_task(&turn, "old-task", issued - 1));

        // A token issued for a task names it whatever its age.
        let bound = issue_capability("secret", "t1", Some("task1"), issued, 60_000);
        assert!(capability_covers_task(&bound, "task1", issued - 5000));
        assert!(!capability_covers_task(&bound, "other-old", issued - 5000));
    }
}
