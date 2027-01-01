use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

pub async fn fixture_model() -> Result<String> {
    fixture_model_with_tools(
        false, false, false, false, false, false, false, false, false,
    )
    .await
}

pub async fn fixture_catalog() -> Result<String> {
    fixture_model_with_tools(
        false, false, false, false, false, false, false, false, false,
    )
    .await
}

pub async fn fixture_tool_model() -> Result<String> {
    fixture_model_with_tools(true, false, false, false, false, false, false, false, false).await
}

pub async fn fixture_domain_tool_model() -> Result<String> {
    fixture_model_with_tools(true, true, false, false, false, false, false, false, false).await
}

pub async fn fixture_browser_tool_model() -> Result<String> {
    fixture_model_with_tools(true, false, true, false, false, false, false, false, false).await
}

pub async fn fixture_computer_tool_model() -> Result<String> {
    fixture_model_with_tools(true, false, false, true, false, false, false, false, false).await
}

pub async fn fixture_skill_model() -> Result<String> {
    fixture_model_with_tools(false, false, false, false, true, false, false, false, false).await
}

pub async fn fixture_task_model() -> Result<String> {
    fixture_model_with_tools(false, false, false, false, false, true, false, false, false).await
}
pub async fn fixture_background_task_model() -> Result<String> {
    fixture_model_with_tools(false, false, false, false, false, true, false, false, true).await
}

/// A model fixture that calls Alma's native AskUserQuestion tool once, then
/// completes after the tool result is present. Used by the LOOP handoff E2E.
pub async fn fixture_question_model() -> Result<String> {
    fixture_model_with_tools(false, false, false, false, false, false, true, false, false).await
}

/// A model fixture that calls one configured destructive MCP tool once.
pub async fn fixture_approval_model() -> Result<String> {
    fixture_model_with_tools(false, false, false, false, false, false, false, true, false).await
}

async fn fixture_model_with_tools(
    tool_loop: bool,
    domain: bool,
    browser: bool,
    computer: bool,
    skill: bool,
    task: bool,
    question: bool,
    approval: bool,
    background_task: bool,
) -> Result<String> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let base = format!("http://{}/v1", listener.local_addr()?);
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut reader = BufReader::new(&mut socket);
                let mut line = String::new();
                let mut len = 0;
                loop {
                    line.clear();
                    if reader.read_line(&mut line).await? == 0 {
                        return Ok::<_, anyhow::Error>(());
                    }
                    if line.trim().is_empty() {
                        break;
                    }
                    if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        len = value.trim().parse()?;
                    }
                }
                ensure!(len < 2_000_000, "测试请求超限");
                let mut bytes = vec![0; len];
                reader.read_exact(&mut bytes).await?;
                let body: Value = serde_json::from_slice(&bytes)?;
                let has_devices_tool = body["tools"].as_array().is_some_and(|tools| {
                    tools.iter().any(|tool| {
                        let name = tool["function"]["name"]
                            .as_str()
                            .or_else(|| tool["name"].as_str())
                            .unwrap_or_default();
                        if task {
                            name == "Task"
                        } else if computer {
                            name.ends_with("__loop_computer_capabilities")
                        } else if browser {
                            name.ends_with("__loop_browser_state")
                        } else if domain {
                            name.ends_with("__loop_list_devices")
                        } else if skill {
                            name == "Skill"
                        } else {
                            name == "loop_android_devices"
                                || name.ends_with("__loop_android_devices")
                        }
                    })
                });
                let has_tool_result = body["messages"].as_array().is_some_and(|messages| {
                    messages.iter().any(|message| message["role"] == "tool")
                });
                if tool_loop || skill {
                    let names: Vec<_> = body["tools"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|tool| {
                            tool["function"]["name"]
                                .as_str()
                                .or_else(|| tool["name"].as_str())
                        })
                        .collect();
                    if skill {
                        ensure!(names.iter().any(|name| *name == "Skill"));
                    } else {
                        ensure!(names.iter().any(|name| *name == "AskUserQuestion"));
                    }
                }
                let has_question_tool = body["tools"].as_array().is_some_and(|tools| {
                    tools.iter().any(|tool| {
                        let name = tool["function"]["name"]
                            .as_str()
                            .or_else(|| tool["name"].as_str())
                            .unwrap_or_default();
                        name == "AskUserQuestion"
                    })
                });
                let call_question = question && has_question_tool && !has_tool_result;
                let approval_tool =
                    body["tools"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .find_map(|tool| {
                            let name = tool["function"]["name"]
                                .as_str()
                                .or_else(|| tool["name"].as_str())
                                .unwrap_or_default();
                            (name == "run_script" || name.contains("fixture_approval"))
                                .then_some(name.to_owned())
                        });
                let call_approval = approval && approval_tool.is_some() && !has_tool_result;
                let user_text = body["messages"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|message| message["role"] == "user")
                    .flat_map(|message| {
                        let mut texts = Vec::new();
                        if let Some(text) = message["content"].as_str() {
                            texts.push(text.to_owned());
                        }
                        if let Some(parts) = message["content"].as_array() {
                            texts.extend(
                                parts
                                    .iter()
                                    .filter_map(|part| part["text"].as_str().map(str::to_owned)),
                            );
                        }
                        texts
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                let skill_name = if user_text.contains("phone-execution") {
                    "phone-execution"
                } else {
                    "loop-android"
                };
                let skill_requested = skill
                    && (user_text.contains("loop-android")
                        || user_text.contains("phone-execution"));
                let call_tool =
                    (tool_loop || task || skill_requested) && has_devices_tool && !has_tool_result;
                let tool_name = if task {
                    "Task"
                } else if skill_requested {
                    "Skill"
                } else if computer {
                    "loop-computer-thread__loop_computer_capabilities"
                } else if browser {
                    "loop-browser-owner__loop_browser_state"
                } else if domain {
                    "loop-domain__loop_list_devices"
                } else {
                    "loop-android__loop_android_devices"
                };
                let final_text = if task {
                    "LOOP 已连接"
                } else if skill_requested {
                    "Skill tool 已加载 LOOP Android 内容"
                } else if computer {
                    "LOOP 电脑任务状态已读取"
                } else if browser {
                    "LOOP 浏览器状态已读取"
                } else if domain {
                    "LOOP domain 执行器已执行"
                } else {
                    "LOOP Android 工具已执行"
                };
                let task_args = if background_task {
                    r#"{"description":"后台检查 LOOP 状态","prompt":"后台读取当前 LOOP 状态并保持运行","subagent_type":"general-purpose","run_in_background":true}"#
                } else {
                    r#"{"description":"检查 LOOP 状态","prompt":"读取当前 LOOP 状态并返回一句简短结论","subagent_type":"general-purpose"}"#
                };
                let skill_args = if skill_name == "phone-execution" {
                    r#"{"skill":"phone-execution"}"#
                } else {
                    r#"{"skill":"loop-android"}"#
                };
                let question_args = r#"{"questions":[{"header":"选择方式","question":"请选择继续方式","options":[{"label":"继续","description":"继续当前回合"},{"label":"停止","description":"停止当前回合"}]}]}"#;
                let approval_args = if approval_tool.as_deref() == Some("run_script") {
                    "{\"description\":\"LOOP handoff fixture approval\",\"code\":\"console.log('loop-handoff-fixture')\",\"language\":\"javascript\"}"
                } else {
                    "{}"
                };
                let message = if call_question {
                    json!({"role":"assistant","content":null,"tool_calls":[{"id":"call-question","type":"function","function":{"name":"AskUserQuestion","arguments":question_args}}]})
                } else if call_approval {
                    json!({"role":"assistant","content":null,"tool_calls":[{"id":"call-approval","type":"function","function":{"name":approval_tool.as_deref().unwrap(),"arguments":approval_args}}]})
                } else if call_tool {
                    json!({"role":"assistant","content":null,"tool_calls":[{"id":if task { "call-task" } else if skill { "call-skill" } else { "call-loop-tool" },"type":"function","function":{"name":tool_name,"arguments":if task { task_args } else if skill { skill_args } else { "{}" }}}]})
                } else if question && has_tool_result {
                    json!({"role":"assistant","content":"用户选择已收到，LOOP 回合继续完成"})
                } else if approval && has_tool_result {
                    json!({"role":"assistant","content":"审批已通过，LOOP 回合继续完成"})
                } else if task && has_tool_result {
                    json!({"role":"assistant","content":"子 Agent 已完成，LOOP 回合继续完成"})
                } else if skill && has_tool_result {
                    json!({"role":"assistant","content":final_text})
                } else if tool_loop {
                    json!({"role":"assistant","content":final_text})
                } else {
                    json!({"role":"assistant","content":"LOOP 已连接"})
                };
                let finish_reason = if call_question || call_approval || call_tool {
                    "tool_calls"
                } else {
                    "stop"
                };
                if body["stream"] != true {
                    let response=json!({"id":"fixture","model":"loop-test","object":"chat.completion","choices":[{"index":0,"message":message,"finish_reason":finish_reason}]}).to_string();
                    socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{response}").as_bytes()).await?;
                    return Ok(());
                }
                socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n").await?;
                let chunks = if user_text.contains("LOOP_WORKSPACE_RULES_PROBE") {
                    // Inspect only a synthetic request. Never echo the provider prompt or paths.
                    let wire = body["messages"].to_string();
                    let rules = wire.split_once("<project_instructions>")
                        .and_then(|(_, rest)| rest.split_once("</project_instructions>"))
                        .map_or("", |(rules, _)| rules);
                    let checks = json!({
                        "profile": rules.contains("LOOP 运行规则"),
                        "workspace": rules.contains("LOOP_WORKSPACE_ONLY"),
                        "chinese": rules.contains("简体中文"),
                        "public": rules.contains("公开"),
                    });
                    vec![
                        json!({"id":"fixture","model":"loop-test","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":checks.to_string()},"finish_reason":null}]}),
                        json!({"id":"fixture","model":"loop-test","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}),
                    ]
                } else if call_question {
                    vec![
                        json!({"id":"fixture","model":"loop-test","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call-question","type":"function","function":{"name":"AskUserQuestion","arguments":question_args}}]},"finish_reason":"tool_calls"}]}),
                        json!({"id":"fixture","model":"loop-test","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}),
                    ]
                } else if call_approval {
                    vec![
                        json!({"id":"fixture","model":"loop-test","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":"call-approval","type":"function","function":{"name":approval_tool.as_deref().unwrap(),"arguments":approval_args}}]},"finish_reason":"tool_calls"}]}),
                        json!({"id":"fixture","model":"loop-test","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}),
                    ]
                } else if call_tool {
                    let call_id = if task {
                        "call-task"
                    } else if skill_requested {
                        "call-skill"
                    } else {
                        "call-loop-tool"
                    };
                    let args = if task {
                        task_args
                    } else if skill_requested {
                        skill_args
                    } else {
                        "{}"
                    };
                    vec![
                        json!({"id":"fixture","model":"loop-test","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","tool_calls":[{"index":0,"id":call_id,"type":"function","function":{"name":tool_name,"arguments":args}}]},"finish_reason":"tool_calls"}]}),
                        json!({"id":"fixture","model":"loop-test","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}),
                    ]
                } else if skill_requested && has_tool_result {
                    vec![
                        json!({"id":"fixture","model":"loop-test","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":final_text},"finish_reason":null}]}),
                        json!({"id":"fixture","model":"loop-test","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}),
                    ]
                } else if tool_loop {
                    vec![
                        json!({"id":"fixture","model":"loop-test","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":final_text},"finish_reason":null}]}),
                        json!({"id":"fixture","model":"loop-test","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}),
                    ]
                } else {
                    vec![
                        json!({"id":"fixture","model":"loop-test","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"LOOP "},"finish_reason":null}]}),
                        json!({"id":"fixture","model":"loop-test","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"已连接"},"finish_reason":null}]}),
                        json!({"id":"fixture","model":"loop-test","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}),
                    ]
                };
                for chunk in chunks {
                    socket
                        .write_all(format!("data: {chunk}\n\n").as_bytes())
                        .await?;
                    tokio::time::sleep(Duration::from_millis(250)).await;
                }
                socket.write_all(b"data: [DONE]\n\n").await?;
                Ok(())
            });
        }
    });
    Ok(base)
}
