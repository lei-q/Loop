//! 首批已审阅脚本的白名单。目录和文件来自用户选择，绝不接受模型传路径或 CLI 参数。
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::Path;

pub use loop_core::sma::Script;
pub const SCRIPTS: [Script; 6] = [
    Script::Comment,
    Script::Browse,
    Script::DouyinBrowse,
    Script::KuaishouBrowse,
    Script::BilibiliBrowse,
    Script::WeiboBrowse,
];

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct BundleManifest {
    pub schema: u32,
    pub bundle_version: String,
    pub scripts: std::collections::BTreeMap<String, String>,
}

pub(crate) fn read_manifest(dir: &Path) -> Result<Option<BundleManifest>> {
    let path = dir.join("sma_bundle.json");
    if !path.is_file() {
        return Ok(None);
    }
    let manifest: BundleManifest =
        serde_json::from_slice(&std::fs::read(&path)?).context("SMA bundle 清单格式错误")?;
    ensure!(manifest.schema == 1, "不支持的 SMA bundle 清单版本");
    ensure!(
        !manifest.bundle_version.trim().is_empty(),
        "SMA bundle 缺少版本"
    );
    ensure!(
        manifest.scripts.len() == SCRIPTS.len(),
        "SMA bundle 脚本清单不完整"
    );
    for script in SCRIPTS {
        let id = script.id();
        let hash = manifest.scripts.get(id).context("SMA bundle 缺少脚本")?;
        ensure!(
            hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()),
            "SMA bundle 哈希格式错误"
        );
        let data =
            std::fs::read(dir.join(format!("{id}.py"))).context("SMA bundle 缺少脚本文件")?;
        ensure!(
            format!("{:x}", Sha256::digest(data)) == hash.to_ascii_lowercase(),
            "SMA bundle 脚本哈希不匹配"
        );
        ensure!(script.source(dir).is_ok(), "SMA bundle 脚本不是已审阅版本");
    }
    Ok(Some(manifest))
}

pub(crate) trait ScriptFile {
    fn source(self, dir: &Path) -> Result<String>;
}
impl ScriptFile for Script {
    fn source(self, dir: &Path) -> Result<String> {
        let expected = match self {
            Self::Comment => "c2ec2ae1bba23d545b182d5becedf98a408f36e05235fdc71f919bd6a712a1de",
            Self::Browse => "ffbfc26595332f3d09b49e2c3d03fad5b4629288cfc46d25d1836aea4fc3b0c6",
            Self::DouyinBrowse => {
                "644960aad5c122381eb76595a56b9d666c78d74729d60fd0fb28f8791882bc2a"
            }
            Self::KuaishouBrowse => {
                "21e08d9ca65721f09782b387b63ce7251fa4d3d8b9b61663ed4d271193a92545"
            }
            Self::BilibiliBrowse => {
                "bd4ec5b3a8e4637ebf587f55d661d2b1efae98eb1b5a2c7545d6f137fbeff6b5"
            }
            Self::WeiboBrowse => "dad2454eef8afc9ac07e9c050f55b954dce9b05c443e20baa31dda845f456ece",
        };
        let path = dir.join(format!("{}.py", self.id()));
        let err = "请在设置 → 环境与云机 → SMA 运行环境导入匹配的 script 目录";
        let meta = path.metadata().context(err)?;
        ensure!(meta.is_file() && meta.len() < 128 * 1024, "{err}");
        let data = std::fs::read(path).context(err)?;
        ensure!(
            format!("{:x}", Sha256::digest(&data)) == expected,
            "脚本版本不匹配，{err}"
        );
        Ok(String::from_utf8(data)?)
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub script: Script,
    pub account: String,
    pub phone: Option<String>,
    pub params: Params,
    #[serde(rename = "_thread")]
    pub thread: String,
    #[serde(default)]
    pub allow: Vec<String>,
}
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Params {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_url_list: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub comment_list: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub run_seconds: Option<u32>,
}

fn douyin_link(s: &str) -> bool {
    // 上游 BrowserManager 将链接交给 adb shell，P1b 只接受规范作品链接和短链接。
    if let Some(id) = s.strip_prefix("https://www.douyin.com/video/") {
        return (5..=24).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit());
    }
    if let Some(code) = s.strip_prefix("https://v.douyin.com/") {
        let code = code.strip_suffix('/').unwrap_or(code);
        return (4..=64).contains(&code.len())
            && code
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    }
    false
}
pub fn safe_serial(serial: &str) -> bool {
    !serial.is_empty()
        && serial.len() <= 160
        && !serial.starts_with('-')
        && serial
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))
}
impl Request {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            !self.thread.trim().is_empty() && !self.account.trim().is_empty(),
            "需要明确的话题和已绑定账号"
        );
        let p = &self.params;
        match self.script {
            Script::Comment => {
                ensure!(
                    self.allow.iter().any(|w| w == "点赞")
                        && self.allow.iter().any(|w| w == "评论"),
                    "此脚本会先点赞再评论，需明确允许两个动作"
                );
                ensure!(p.run_seconds.is_none(), "评论流程不接受浏览时长");
                ensure!(
                    p.target_url_list.as_deref().is_some_and(douyin_link),
                    "请提供单个规范抖音视频链接或 v.douyin.com 短链接，不含额外参数"
                );
                let text = p.comment_list.as_deref().unwrap_or_default();
                ensure!(
                    !text.is_empty()
                        && text.trim() == text
                        && text.chars().count() <= 200
                        && !text.chars().any(char::is_control)
                        && !text.contains("\\n"),
                    "请提供一条不超过 200 字的单行评论原文"
                );
            }
            Script::Browse
            | Script::DouyinBrowse
            | Script::KuaishouBrowse
            | Script::BilibiliBrowse
            | Script::WeiboBrowse => {
                ensure!(
                    self.allow.is_empty()
                        && p.target_url_list.is_none()
                        && p.comment_list.is_none(),
                    "只支持限时纯浏览，不含互动或搜索"
                );
                ensure!(
                    matches!(p.run_seconds, Some(10..=1800)),
                    "浏览时长须为 10 至 1800 秒"
                );
            }
        }
        Ok(())
    }
    pub fn details(&self) -> String {
        match self.script {
            Script::Comment => format!(
                "先点赞，再发送一条评论。\n作品：{}\n评论：{}",
                self.params.target_url_list.as_deref().unwrap_or_default(),
                self.params.comment_list.as_deref().unwrap_or_default()
            ),
            Script::Browse
            | Script::DouyinBrowse
            | Script::KuaishouBrowse
            | Script::BilibiliBrowse
            | Script::WeiboBrowse => format!(
                "浏览推荐页 {} 秒，不搜索、不点赞、不收藏、不关注。",
                self.params.run_seconds.unwrap_or_default()
            ),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn douyin_browse_accepts_only_duration() {
        let ok = json!({"script":"douyin/douyin_nurturing","params":{"run_seconds":30},"account":"a","_thread":"t"});
        assert!(
            serde_json::from_value::<Request>(ok.clone())
                .unwrap()
                .validate()
                .is_ok()
        );
        for (k, v) in [
            ("allow", json!(["点赞"])),
            ("params", json!({"run_seconds":5})),
            ("params", json!({"run_seconds":30,"comment_list":"好"})),
            ("params", json!({"run_seconds":30,"search_keywords":"x"})),
        ] {
            let mut a = ok.clone();
            a[k] = v;
            assert!(
                serde_json::from_value::<Request>(a).map_or(true, |r| r.validate().is_err()),
                "{k}"
            );
        }
    }

    #[test]
    fn kuaishou_browse_accepts_only_duration() {
        let ok = json!({"script":"ks/ks_nurturing","params":{"run_seconds":30},"account":"a","_thread":"t"});
        assert!(
            serde_json::from_value::<Request>(ok.clone())
                .unwrap()
                .validate()
                .is_ok()
        );
        let mut bad = ok;
        bad["allow"] = json!(["关注"]);
        assert!(
            serde_json::from_value::<Request>(bad)
                .unwrap()
                .validate()
                .is_err()
        );
    }

    #[test]
    fn bilibili_browse_accepts_only_duration() {
        let ok = json!({"script":"bilibili/bili_nurturing","params":{"run_seconds":30},"account":"a","_thread":"t"});
        assert!(
            serde_json::from_value::<Request>(ok.clone())
                .unwrap()
                .validate()
                .is_ok()
        );
        let mut bad = ok;
        bad["allow"] = json!(["点赞"]);
        assert!(
            serde_json::from_value::<Request>(bad)
                .unwrap()
                .validate()
                .is_err()
        );
    }

    #[test]
    fn bundle_manifest_rejects_incomplete_or_bad_hashes_before_import() {
        let root =
            std::env::temp_dir().join(format!("loop-sma-manifest-{}", rand::random::<u64>()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            root.join("sma_bundle.json"),
            r#"{"schema":1,"bundle_version":"1.0.0","scripts":{}}"#,
        )
        .unwrap();
        assert!(read_manifest(&root).is_err());
        std::fs::write(
            root.join("sma_bundle.json"),
            r#"{"schema":2,"bundle_version":"1.0.0","scripts":{}}"#,
        )
        .unwrap();
        assert!(read_manifest(&root).is_err());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn weibo_browse_accepts_only_duration() {
        let ok = json!({"script":"weibo/weibo_nurturing","params":{"run_seconds":30},"account":"a","_thread":"t"});
        assert!(
            serde_json::from_value::<Request>(ok.clone())
                .unwrap()
                .validate()
                .is_ok()
        );
        let mut bad = ok;
        bad["allow"] = json!(["点赞"]);
        assert!(
            serde_json::from_value::<Request>(bad)
                .unwrap()
                .validate()
                .is_err()
        );
    }

    #[test]
    fn rejects_unknown_script_or_runtime_arguments() {
        let mut a = json!({"script":"xhs/base/xhs_ces_nurturing","params":{"run_seconds":30},"account":"a","_thread":"t"});
        assert!(
            serde_json::from_value::<Request>(a.clone())
                .unwrap()
                .validate()
                .is_ok()
        );
        for k in [
            "deviceName",
            "appium_url",
            "like_action_prob",
            "search_keywords",
            "variables",
        ] {
            a["params"][k] = json!(1);
            assert!(serde_json::from_value::<Request>(a.clone()).is_err());
            a["params"].as_object_mut().unwrap().remove(k);
        }
        a["script"] = json!("../../other.py");
        assert!(serde_json::from_value::<Request>(a).is_err());
    }
    #[test]
    fn comment_is_one_explicit_pair() {
        let mut a:Request=serde_json::from_value(json!({"script":"douyin/douyin_comment","params":{"target_url_list":"https://v.douyin.com/Test_0123/","comment_list":"今天很棒"},"account":"a","_thread":"t","allow":["评论"]})).unwrap();
        assert!(a.validate().is_err());
        a.allow.push("点赞".into());
        assert!(a.validate().is_ok());
        for text in ["", "a\nb", "a\\nb"] {
            a.params.comment_list = Some(text.into());
            assert!(a.validate().is_err());
        }
        for link in [
            "https://v.douyin.com.evil/abcde",
            "https://v.douyin.com/12345/?x=abc",
            "https://v.douyin.com/12345/\nxxx",
        ] {
            assert!(!douyin_link(link));
        }
        assert!(safe_serial("emulator-5554"));
        assert!(safe_serial("127.0.0.1:5555"));
        assert!(!safe_serial("a; echo"));
    }
}
