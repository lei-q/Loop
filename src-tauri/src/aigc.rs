//! Desktop-only media generation. A POST is issued exactly once. Video polling
//! uses the durable upstream id, independently of the canvas component lifetime.
use crate::commands::AppState;
use base64::{Engine, engine::general_purpose::STANDARD};
use loop_core::settings;
use reqwest::{Client, RequestBuilder, multipart};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;
use tauri::{State, ipc::Response};

type R<T> = Result<T, String>;

fn client(seconds: u64) -> R<Client> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    Client::builder()
        .timeout(Duration::from_secs(seconds))
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .build()
        .map_err(|_| "暂时无法连接生成服务".into())
}

fn auth(state: &AppState, req: RequestBuilder) -> R<RequestBuilder> {
    let s = state.engine.settings();
    let p = s
        .providers
        .get("loop")
        .filter(|p| !p.api_key.trim().is_empty())
        .ok_or("请先登录 LOOP 或在模型设置中配置 LOOP 官方服务")?;
    let app = p
        .extra
        .get("appId")
        .and_then(Value::as_str)
        .unwrap_or("loop");
    Ok(req
        .bearer_auth(&p.api_key)
        .header("X-OneCloud-App", crate::account::source_app(app)))
}

fn gateway() -> &'static str {
    settings::builtin("loop")
        .expect("built-in LOOP provider")
        .base_url
}

async fn send(req: RequestBuilder) -> R<reqwest::Response> {
    let res = req
        .send()
        .await
        .map_err(|_| "连接中断，请核对用量后再决定是否重新生成")?;
    if res.status().is_success() {
        return Ok(res);
    }
    Err(match res.status().as_u16() {
        401 | 403 => "请检查 LOOP 登录状态和模型权限".into(),
        402 | 422 => "请核对点数余额及生成参数".into(),
        429 => "平台繁忙，请稍后再试".into(),
        code => format!("生成服务返回 HTTP {code}，请核对模型和参数"),
    })
}

async fn json_reply(req: RequestBuilder) -> R<Value> {
    send(req)
        .await?
        .json()
        .await
        .map_err(|_| "服务返回的任务信息不完整".into())
}

fn models(data: &Value, default_rate: f64) -> Vec<Value> {
    let rate = data["creditsPerUsd"]
        .as_f64()
        .or(data["credits_per_usd"].as_f64())
        .unwrap_or(default_rate);
    data["data"]
        .as_array()
        .or_else(|| data["models"].as_array())
        .into_iter()
        .flatten()
        .filter_map(|m| {
            let id = m["id"].as_str()?;
            let kind = match m["mode"].as_str()?.to_ascii_lowercase().as_str() {
                "image" | "image_generation" => "image",
                "video" | "video_generation" => "video",
                "audio_speech" | "tts" | "speech" => "audio",
                _ => return None,
            };
            let p = &m["pricing"];
            let unit = match kind {
                "image" => p["per_image"].as_f64(),
                "video" => p["per_video_second"].as_f64(),
                "audio" => p["per_character"].as_f64(),
                _ => None,
            };
            let mut rates = json!({});
            for (key, price) in p["per_video_second_by_resolution"]
                .as_object()
                .into_iter()
                .flatten()
            {
                if let Some(n) = price.as_f64() {
                    rates[key] = json!(n * rate);
                }
            }
            Some(json!({"kind": kind,"id":id,"unit":unit.map(|n|n*rate),"rates":rates}))
        })
        .collect()
}

#[tauri::command]
pub async fn aigc_models(state: State<'_, AppState>) -> R<Vec<Value>> {
    let data = json_reply(
        client(20)?
            .get(settings::LOOP_CATALOG)
            .header("User-Agent", "Loop"),
    )
    .await?;
    Ok(models(&data, state.engine.settings().usd_cny))
}

#[derive(Deserialize)]
pub struct Request {
    model: String,
    prompt: String,
    kind: String,
    ratio: String,
    seconds: u32,
    resolution: String,
    voice: String,
}

fn payload(r: &Request, count: usize) -> R<(&'static str, Value)> {
    let text = r.prompt.trim();
    if text.is_empty() || text.chars().count() > 4096 || r.model.trim().is_empty() {
        return Err("请选模型并填写 1 到 4096 字的内容".into());
    }
    let size = match r.ratio.as_str() {
        "1:1" => "1024x1024",
        "4:3" => "1152x864",
        "3:4" => "864x1152",
        "16:9" => "1280x720",
        "9:16" => "720x1280",
        _ => return Err("请选择支持的画幅".into()),
    };
    match r.kind.as_str() {
        "image" if count <= 4 => Ok((
            if count == 0 {
                "images/generations"
            } else {
                "images/edits"
            },
            json!({"model":r.model,"prompt":text,"size":size,"n":1}),
        )),
        "video" if count <= 1 && (1..=15).contains(&r.seconds) => Ok((
            "videos",
            json!({"model":r.model,"prompt":text,"seconds":r.seconds.to_string(),"resolution":r.resolution,"ratio":r.ratio}),
        )),
        "audio" if count == 0 => Ok((
            "audio/speech",
            json!({"model":r.model,"input":text,"voice":r.voice,"response_format":"mp3","speed":1}),
        )),
        _ => Err("请核对参考图数量、时长和生成类型".into()),
    }
}

fn post(client: &Client, base: &str, request: &Request, images: Vec<String>) -> R<RequestBuilder> {
    let (path, fields) = payload(request, images.len())?;
    let req = client.post(format!("{base}/{path}"));
    if images.is_empty() {
        return Ok(req.json(&fields));
    }
    let mut form = multipart::Form::new();
    for (key, value) in fields.as_object().unwrap() {
        form = form.text(
            key.clone(),
            value
                .as_str()
                .map(String::from)
                .unwrap_or_else(|| value.to_string()),
        );
    }
    let mut total = 0;
    for (index, encoded) in images.into_iter().enumerate() {
        let bytes = STANDARD
            .decode(encoded)
            .map_err(|_| "无法读取参考图，未提交")?;
        total += bytes.len();
        if bytes.len() > 300 * 1024 || total > 700 * 1024 || !bytes.starts_with(&[255, 216, 255]) {
            return Err("参考图格式或大小不符合要求，未提交".into());
        }
        let field = if request.kind == "video" {
            "input_reference"
        } else {
            "image[]"
        };
        form = form.part(
            field,
            multipart::Part::bytes(bytes)
                .file_name(format!("ref-{index}.jpg"))
                .mime_str("image/jpeg")
                .unwrap(),
        );
    }
    Ok(req.multipart(form))
}

fn video_id(id: &str) -> R<&str> {
    if id.is_empty()
        || id.len() > 512
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_:=+".contains(&b))
    {
        return Err("视频任务编号无效，请先核对平台记录".into());
    }
    Ok(id)
}

async fn binary(mut res: reqwest::Response) -> R<Response> {
    let mut data = vec![];
    while let Some(chunk) = res.chunk().await.map_err(|_| "下载中断，请核对任务状态")? {
        if data.len() + chunk.len() > 256 * 1024 * 1024 {
            return Err("单个生成文件超过 256 MB".into());
        }
        data.extend_from_slice(&chunk);
    }
    if data.is_empty() || data.starts_with(b"{") || data.starts_with(b"<") {
        return Err("没有收到可用的媒体文件".into());
    }
    Ok(Response::new(data))
}

#[tauri::command]
pub async fn aigc_generate(
    state: State<'_, AppState>,
    request: Request,
    images: Vec<String>,
) -> R<Response> {
    let req = auth(&state, post(&client(600)?, gateway(), &request, images)?)?;
    if request.kind == "audio" {
        return binary(send(req).await?).await;
    }
    let data = json_reply(req).await?;
    if request.kind == "video" {
        let id = video_id(data["id"].as_str().unwrap_or_default())?;
        return Ok(Response::new(id.as_bytes().to_vec()));
    }
    let item = &data["data"][0];
    let bytes = if let Some(s) = item["b64_json"].as_str() {
        STANDARD.decode(s).map_err(|_| "图片解码失败")?
    } else {
        let url = item["url"]
            .as_str()
            .ok_or("未收到图片")?
            .parse()
            .map_err(|_| "图片地址无效")?;
        // Use the existing public-media downloader. No account headers go to a CDN.
        let (_, image, bytes) = crate::creative::preview::get(url)
            .await
            .map_err(|_| "图片下载失败，请核对平台记录")?;
        if !image {
            return Err("下载内容并非图片".into());
        }
        bytes
    };
    image::guess_format(&bytes).map_err(|_| "平台未返回有效图片")?;
    Ok(Response::new(bytes))
}

#[tauri::command]
pub async fn aigc_video(state: State<'_, AppState>, id: String) -> R<Response> {
    let url = format!("{}/videos/{}", gateway(), video_id(&id)?);
    let client = client(120)?;
    let data = json_reply(auth(&state, client.get(&url))?).await?;
    match data["status"]
        .as_str()
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "completed" | "succeeded" | "success" | "done" => {
            let req = auth(&state, client.get(format!("{url}/content")))?;
            let res = req
                .send()
                .await
                .map_err(|_| "视频下载中断，请重新查询原任务")?;
            let target = if res.status().is_redirection() {
                res.headers()
                    .get("location")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned)
            } else if !res.status().is_success() {
                return Err(format!(
                    "下载视频失败 HTTP {}，请重新查询原任务",
                    res.status().as_u16()
                ));
            } else if res
                .headers()
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v.contains("json"))
            {
                let meta: Value = res.json().await.map_err(|_| "无法读取视频地址")?;
                meta["url"]
                    .as_str()
                    .or_else(|| meta["video_url"].as_str())
                    .map(str::to_owned)
            } else {
                return binary(res).await;
            };
            // A signed download link must be followed without platform credentials.
            let url = target
                .ok_or("平台未返回视频地址")?
                .parse()
                .map_err(|_| "视频地址无效")?;
            let (_, media, _) = crate::creative::preview::response(url, true)
                .await
                .map_err(|_| "视频下载失败，请重新查询原任务")?;
            binary(media).await
        }
        "queued" | "pending" | "submitted" | "in_progress" | "running" | "processing" => {
            Ok(Response::new(Vec::<u8>::new()))
        }
        "failed" | "cancelled" | "canceled" | "expired" | "error" => {
            Err("视频任务已结束，未生成成片".into())
        }
        _ => Err("暂时无法确认视频状态，请稍后查询".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn multipart_reference_and_voice_wire_format() {
        use reqwest::header::CONTENT_TYPE;
        let client = client(2).unwrap();
        let mut request = Request {
            kind: "image".into(),
            model: "test".into(),
            prompt: "晨光".into(),
            ratio: "4:3".into(),
            seconds: 5,
            resolution: "720p".into(),
            voice: "alloy".into(),
        };
        let base = "http://localhost/v1";
        for (kind, path, field) in [
            ("image", "images/edits", "image[]"),
            ("video", "videos", "input_reference"),
        ] {
            request.kind = kind.into();
            let req = post(
                &client,
                base,
                &request,
                vec![STANDARD.encode([255, 216, 255, 217])],
            )
            .unwrap()
            .build()
            .unwrap();
            assert_eq!(req.url().as_str(), format!("{base}/{path}"));
            assert!(
                req.headers()[CONTENT_TYPE]
                    .to_str()
                    .unwrap()
                    .starts_with("multipart/form-data;")
            );
            let mut req = req;
            let data = http_body_util::BodyExt::collect(req.body_mut().take().unwrap())
                .await
                .unwrap()
                .to_bytes();
            let text = String::from_utf8_lossy(&data);
            assert!(text.contains(&format!("name=\"{field}\"")));
            assert!(text.contains("晨光"));
        }
        request.kind = "audio".into();
        let req = post(&client, base, &request, vec![])
            .unwrap()
            .build()
            .unwrap();
        assert_eq!(req.url().path(), "/v1/audio/speech");
        let body: Value = serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
        assert_eq!(body["input"], "晨光");
        assert_eq!(body["voice"], "alloy");
    }
    #[test]
    fn routes_and_reference_limits() {
        let mut r = Request {
            kind: "image".into(),
            model: "test".into(),
            prompt: "text".into(),
            ratio: "9:16".into(),
            seconds: 5,
            resolution: "720p".into(),
            voice: "alloy".into(),
        };
        assert_eq!(payload(&r, 0).unwrap().1["size"], "720x1280");
        assert_eq!(payload(&r, 2).unwrap().0, "images/edits");
        assert!(payload(&r, 5).is_err());
        r.kind = "video".into();
        assert!(payload(&r, 2).is_err());
        assert_eq!(payload(&r, 1).unwrap().1["seconds"], "5");
        assert!(video_id("../other").is_err());
        r.kind = "audio".into();
        assert_eq!(payload(&r, 0).unwrap().1["input"], "text");
        assert!(payload(&r, 1).is_err());
    }
    #[test]
    fn excludes_transcription_and_preserves_missing_price() {
        let list = models(
            &json!({"data":[{"id":"v","mode":"video_generation","pricing":{"per_video_second_by_resolution":{"720p":0.5}}},{"id":"t","mode":"audio_transcription"},{"id":"s","mode":"tts"}]}),
            7.,
        );
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["rates"]["720p"], 3.5);
        assert!(list[1]["unit"].is_null());
    }
}
