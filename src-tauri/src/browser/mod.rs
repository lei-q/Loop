//! Desktop browser tasks. Only public research accepts explicit operator URLs.
mod check;
mod follow;
mod planner;
pub(crate) mod public;
mod route;
mod runtime;
pub(crate) mod work;
use crate::commands::AppState;
use anyhow::{Result, anyhow, bail, ensure};
pub use check::start;
use check::{inspect_tab, require_online, verify};
use loop_core::{browser as db, social::Post};
use runtime::Browser;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, time::Duration};
use tokio::sync::Mutex;

// A profile owns one CDP stream. Hold the region read lease until that operation
// finishes so a proxy switch or shutdown drains every stream before replacing it.
type Profiles = BTreeMap<u32, std::sync::Arc<Mutex<Option<Browser>>>>;
type Region = tokio::sync::RwLock<std::sync::Mutex<Profiles>>;
static DOMESTIC: Region = Region::const_new(std::sync::Mutex::new(BTreeMap::new()));
static GLOBAL: Region = Region::const_new(std::sync::Mutex::new(BTreeMap::new()));
fn slot(global: bool) -> &'static Region {
    if global { &GLOBAL } else { &DOMESTIC }
}

struct Profile {
    browser: tokio::sync::OwnedMutexGuard<Option<Browser>>,
    _region: tokio::sync::RwLockReadGuard<'static, std::sync::Mutex<Profiles>>,
}

async fn lease(global: bool, index: u32) -> Profile {
    let region = slot(global).read().await;
    let stream = region.lock().unwrap().entry(index).or_default().clone();
    Profile {
        browser: stream.lock_owned().await,
        _region: region,
    }
}

async fn running(user: &str, global: bool) -> bool {
    let region = slot(global).read().await;
    region
        .lock()
        .unwrap()
        .values()
        .any(|slot| match slot.try_lock() {
            Ok(mut b) => b.as_mut().is_some_and(|b| b.owner == user && b.alive()),
            Err(_) => true,
        })
}

async fn close_region(region: &mut std::sync::Mutex<Profiles>) {
    for (_, stream) in std::mem::take(region.get_mut().unwrap()) {
        if let Some(browser) = stream.lock().await.take() {
            browser.close().await;
        }
    }
}

pub async fn shutdown() {
    for s in [&DOMESTIC, &GLOBAL] {
        close_region(&mut *s.write().await).await;
    }
}

#[derive(Serialize, Clone, Copy)]
pub(crate) struct Site {
    id: &'static str,
    global: bool,
    #[serde(skip)]
    home: &'static str,
    #[serde(skip)]
    publish: &'static str,
    #[serde(skip)]
    metrics: &'static str,
}
const fn site(
    id: &'static str,
    global: bool,
    home: &'static str,
    publish: &'static str,
    metrics: &'static str,
) -> Site {
    Site {
        id,
        global,
        home,
        publish,
        metrics,
    }
}
pub(crate) const SITES: &[Site] = &[
    site(
        "xhs",
        false,
        "https://creator.xiaohongshu.com/",
        "https://creator.xiaohongshu.com/publish/publish",
        "https://creator.xiaohongshu.com/",
    ),
    site(
        "douyin",
        false,
        "https://creator.douyin.com/",
        "https://creator.douyin.com/creator-micro/content/upload",
        "https://creator.douyin.com/creator-micro/data-center/overview",
    ),
    site(
        "bilibili",
        false,
        "https://member.bilibili.com/",
        "https://member.bilibili.com/platform/upload/video/frame",
        "https://member.bilibili.com/platform/data-up/index/overview",
    ),
    site(
        "channels",
        false,
        "https://channels.weixin.qq.com/",
        "https://channels.weixin.qq.com/platform/post/create",
        "https://channels.weixin.qq.com/platform",
    ),
    site(
        "kuaishou",
        false,
        "https://cp.kuaishou.com/",
        "https://cp.kuaishou.com/article/publish/video",
        "https://cp.kuaishou.com/",
    ),
    site(
        "weibo",
        false,
        "https://weibo.com/",
        "https://weibo.com/",
        "https://weibo.com/",
    ),
    site(
        "zhihu",
        false,
        "https://www.zhihu.com/",
        "https://www.zhihu.com/upload-video",
        "https://www.zhihu.com/creator",
    ),
    site(
        "youtube",
        true,
        "https://studio.youtube.com/",
        "https://studio.youtube.com/",
        "https://studio.youtube.com/",
    ),
    site(
        "tiktok",
        true,
        "https://www.tiktok.com/tiktokstudio",
        "https://www.tiktok.com/tiktokstudio/upload",
        "https://www.tiktok.com/tiktokstudio/analytics",
    ),
    site(
        "instagram",
        true,
        "https://www.instagram.com/",
        "https://www.instagram.com/",
        "https://www.instagram.com/accounts/insights/",
    ),
    site(
        "x",
        true,
        "https://x.com/home",
        "https://x.com/compose/post",
        "https://x.com/i/account_analytics",
    ),
    site(
        "facebook",
        true,
        "https://www.facebook.com/",
        "https://www.facebook.com/",
        "https://www.facebook.com/professional_dashboard/",
    ),
    site(
        "threads",
        true,
        "https://www.threads.com/",
        "https://www.threads.com/",
        "https://www.threads.com/insights",
    ),
    site(
        "linkedin",
        true,
        "https://www.linkedin.com/feed/",
        "https://www.linkedin.com/feed/",
        "https://www.linkedin.com/analytics/",
    ),
];
fn lookup(platform: &str) -> Result<&'static Site> {
    SITES
        .iter()
        .find(|s| s.id == platform)
        .ok_or_else(|| anyhow!("该平台未开放浏览器功能"))
}
pub(crate) fn owner(state: &AppState) -> String {
    let account = state.account.state();
    let key = if account.logged_in {
        format!("user:{}:{}", account.client_id, account.username)
    } else {
        "local".into()
    };
    format!("{:x}", Sha256::digest(key))
}
fn network(state: &AppState, user: &str, global: bool) -> Result<String> {
    if !global {
        return Ok(String::new());
    }
    let proxy = db::proxy(&state.engine.store, user)?;
    ensure!(!proxy.is_empty(), "请先在手机 → 浏览器中配置海外代理");
    runtime::proxy(&proxy)
}
impl Site {
    fn guide(&self) -> &'static str {
        match self.id {
            "xhs" => "核对图文或视频分区，再检查封面和话题",
            "douyin" => "选择发布类型，核对作品标题和描述",
            "bilibili" => "在视频投稿页选择视频，分区和标签需手动确认",
            "channels" => "打开发表动态，核对视频和短标题",
            "kuaishou" => "打开视频发布，核对封面和作品描述",
            "weibo" => "在首页打开发微博编辑器，标题会合并到正文",
            "zhihu" => "进入视频投稿页，核对标题和简介",
            "youtube" => "在 Studio 选择创建 → 上传视频，核对频道、受众和可见范围",
            "tiktok" => "在 Studio 上传视频，标题会合并到说明",
            "instagram" => "点击创建 → 新帖子，选好素材并进入说明页",
            "x" => "打开新帖编辑框，核对合并后的文案长度",
            "facebook" => "打开创建帖子，核对发帖身份和受众范围",
            "threads" => "打开新串文编辑框，核对首条内容",
            "linkedin" => "在动态页选择发起帖子，核对受众和附件",
            _ => "核对账号和内容格式",
        }
    }
}

pub async fn preflight(
    state: &AppState,
    post: &Post,
    platform: &str,
    sites: &[Site],
) -> Result<String> {
    let user = owner(state);
    let site = sites
        .iter()
        .find(|s| s.id == platform)
        .ok_or_else(|| anyhow!("不支持该平台"))?;
    let b = db::bindings(&state.engine.store, &user)?
        .into_iter()
        .find(|b| Some(&b.id) == post.browser_binding.as_ref() && b.valid && b.platform == platform)
        .ok_or_else(|| anyhow!("当前用户没有匹配的浏览器绑定"))?;
    ensure!(runtime::executable().is_some(), "请安装 Chrome 或 Edge");
    let proxy = network(state, &user, site.global)?;
    check::check_now(state, &user, &b, site, false).await?;
    let channel = if site.global {
        "海外浏览器"
    } else {
        "国内浏览器"
    };
    let format = site.guide();
    Ok(format!(
        "{channel} · {} · {format}。到时在发布记录核对身份并在网页点发布。{}",
        b.identity,
        if proxy.is_empty() {
            String::new()
        } else {
            format!("代理 {proxy}")
        }
    ))
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
pub enum Action {
    List,
    Research {
        urls: Vec<String>,
        goal: String,
        overseas: bool,
    },
    WorkSteps {
        id: String,
    },
    WorkStart {
        request: work::Request,
    },
    WorkControl {
        id: String,
        revision: i64,
        control: work::Control,
    },
    Alerts,
    Acknowledge {
        id: String,
        alert: String,
    },
    Schedule {
        id: String,
        minutes: i64,
    },
    Check {
        id: String,
    },
    Collect {
        id: String,
    },
    Recover {
        task: String,
    },
    ConfirmLink {
        task: String,
        url: String,
    },
    SetProxy {
        value: String,
    },
    TestProxy,
    Close {
        global: bool,
    },
    Open {
        #[serde(default)]
        profile: u32,
        platform: String,
    },
    Probe {
        #[serde(default)]
        profile: u32,
        platform: String,
    },
    Watch {
        #[serde(default)]
        profile: u32,
        platform: String,
    },
    Add {
        #[serde(default)]
        profile: u32,
        platform: String,
        identity: String,
        handle: String,
    },
    Bind {
        #[serde(default)]
        profile: u32,
        platform: String,
        account: String,
        identity: String,
    },
    Associate {
        id: String,
        account: String,
    },
    CorrectXhsIdentity {
        id: String,
        previous: String,
        identity: String,
    },
    Separate {
        id: String,
        handle: String,
    },
    Unbind {
        id: String,
    },
    Analytics {
        id: String,
    },
    Read {
        id: String,
    },
    Save {
        id: String,
        scope: String,
        metrics: BTreeMap<String, String>,
    },
    Prepare {
        task: String,
    },
    Fill {
        task: String,
    },
    Resolve {
        task: String,
        published: bool,
    },
}
const KEYS: &[&str] = &[
    "粉丝数",
    "粉丝总数",
    "总粉丝",
    "粉丝",
    "新增粉丝",
    "关注",
    "获赞",
    "获赞与收藏",
    "微博数",
    "播放量",
    "观看量",
    "观看次数",
    "浏览量",
    "阅读量",
    "曝光量",
    "点击率",
    "完播率",
    "平均观看时长",
    "点赞数",
    "点赞",
    "收藏",
    "评论",
    "分享",
    "Followers",
    "Views",
    "Impressions",
    "Subscribers",
    "Likes",
    "Comments",
    "Shares",
    "Reach",
];

async fn instance<'a>(
    state: &AppState,
    user: &str,
    global: bool,
    profile: u32,
    slot: &'a mut Profile,
) -> Result<&'a mut Browser> {
    let proxy = network(state, user, global)?;
    if let Some(b) = slot.browser.as_mut()
        && (b.owner != user || b.network != proxy || !b.alive())
    {
        slot.browser.take().unwrap().close().await;
    }
    if slot.browser.is_none() {
        let region = if global { "global" } else { "cn" };
        let dir = state
            .engine
            .paths
            .runs
            .with_file_name("browser-profiles")
            .join(user)
            .join(if profile == 0 {
                region.to_owned()
            } else {
                format!("{region}-{profile}")
            });
        *slot.browser = Some(Browser::start(&dir, user, &proxy).await?);
    }
    ensure!(owner(state) == user, "当前 LOOP 用户已变更");
    Ok(slot.browser.as_mut().unwrap())
}
fn metrics_url(site: &Site, b: &db::Binding) -> String {
    let uid = b.identity.trim_start_matches('@');
    if site.id == "weibo"
        && site.metrics == "https://weibo.com/"
        && !uid.is_empty()
        && uid.bytes().all(|v| v.is_ascii_digit())
    {
        return format!("{}u/{uid}", site.metrics);
    }
    site.metrics.to_owned()
}

fn script(site: &Site, url: &str, op: &str, expected: &str, extra: Value) -> Result<String> {
    let url = tauri::Url::parse(url)?;
    let mut args = json!({"op":op,"platform":site.id,"expected":expected,"origin":url.origin().ascii_serialization(),"keys":KEYS});
    if matches!(op, "fill" | "upload" | "ready" | "verify") {
        args["path"] = json!(url.path());
    }
    if let Some(v) = extra.as_object() {
        args.as_object_mut().unwrap().extend(v.clone());
    }
    Ok(format!(
        "({}\n)({}, {args})",
        include_str!("page.js"),
        include_str!("adapters.js")
    ))
}
async fn fill(
    browser: &mut Browser,
    session: &str,
    site: &Site,
    expected: &str,
    post: &Post,
) -> Result<String> {
    let url = site.publish;
    let media = post.files.iter().map(|path| -> Result<Value> {
        Ok(json!({"name":path.file_name().and_then(|v|v.to_str()).ok_or_else(||anyhow!("素材名无效"))?,
            "size":path.metadata()?.len()}))
    }).collect::<Result<Vec<_>>>()?;
    if !post.files.is_empty() {
        let video = loop_core::sma::media_kind(&post.files) == "video";
        browser
            .files(
                session,
                &script(
                    site,
                    url,
                    "upload",
                    expected,
                    json!({"video":video,"count":post.files.len()}),
                )?,
                &post.files,
            )
            .await?;
    }
    let js = script(
        site,
        url,
        "fill",
        expected,
        json!({"title":post.title,"body":post.body}),
    )?;
    // Wait for a composer without repeating a partial or ambiguous write.
    let mut attempted = false;
    for _ in 0..20 {
        let v = browser.eval(session, &js).await?;
        if v["status"] == "notComposer" {
            tokio::time::sleep(Duration::from_millis(400)).await;
            continue;
        }
        require_online(&v)?;
        ensure!(
            v["occupied"] != true,
            "页面已有内容，请手动核对，勿重复上传"
        );
        attempted = true;
        break;
    }
    ensure!(attempted, "编辑区未就绪，请核实网页草稿和素材，勿重复上传");
    verify_draft(browser, session, site, expected, post, &media).await
}

async fn verify_draft(
    browser: &mut Browser,
    session: &str,
    site: &Site,
    expected: &str,
    post: &Post,
    media: &[Value],
) -> Result<String> {
    let read = script(
        site,
        site.publish,
        "verify",
        expected,
        json!({"title":post.title,"body":post.body,"media":media}),
    )?;
    // Re-resolve fields after application hydration. Never replay the input events here.
    let mut previous = Value::Null;
    for _ in 0..6 {
        tokio::time::sleep(Duration::from_millis(280)).await;
        let v = browser.eval(session, &read).await?;
        ensure!(
            v["status"] != "notComposer",
            "编辑区已变化，请在原网页核实草稿，勿重复上传"
        );
        require_online(&v)?;
        let upload = match v["upload"].as_str() {
            Some("none") => "",
            Some("complete") => "网页提示素材上传完成。",
            Some("selected") => "已核对所选素材，上传结果待核实。",
            Some("pending") => "素材仍在上传，请等待网页处理完成。",
            Some("failed") => bail!("网页提示上传失败，请检查原网页，勿重复提交"),
            Some("mismatch") => bail!("所选素材已变化，请核对原网页，勿重复提交"),
            _ => "暂时无法确认素材状态，请核对网页上传记录。",
        };
        if previous == v && v["title"] == true && v["body"] == true {
            return Ok(format!(
                "已尝试填写，回读文案一致。{upload}请在网页核对账号并亲自发布。"
            ));
        }
        previous = v;
    }
    let field = match (previous["title"] == true, previous["body"] == true) {
        (true, false) => "正文",
        (false, true) => "标题",
        (false, false) => "标题和正文",
        _ => "网页状态",
    };
    bail!("{field}未能稳定核对，请在原网页检查并补齐，勿重复上传")
}
async fn test_proxy(b: &mut Browser) -> Result<Value> {
    let url = "https://example.com/";
    b.open("proxy", url).await?;
    let s = b.attach("proxy").await?;
    let start = std::time::Instant::now();
    let mut ok = false;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(250)).await;
        if b.eval(&s,"location.origin==='https://example.com' && document.readyState==='complete' && document.title==='Example Domain'").await.is_ok_and(|v|v==true){ok=true;break}
    }
    b.detach(&s).await;
    ensure!(ok, "未能通过代理加载测试页，请检查网络和浏览器代理认证");
    Ok(json!(format!(
        "测试页加载成功 · {} ms",
        start.elapsed().as_millis()
    )))
}

async fn inspect_login(browser: &mut Browser, site: &Site, expected: &str) -> Result<Value> {
    if matches!(site.id, "weibo" | "xhs" | "bilibili" | "channels") {
        let probe = script(site, site.home, "probe", expected, Value::Null)?;
        let data = browser.probe_login(site.id, site.home, &probe).await?;
        if site.id == "bilibili" && data["status"] == "needsSpace" {
            return check::bili_space(browser, site, expected).await;
        }
        return Ok(data);
    }
    inspect_tab(
        browser,
        site,
        site.id,
        site.home,
        "probe",
        expected,
        Value::Null,
        false,
    )
    .await
}

async fn execute(state: &AppState, action: Action, sites: &[Site]) -> Result<Value> {
    use Action::*;
    let user = owner(state);
    let store = &state.engine.store;
    match &action {
        Research {
            urls,
            goal,
            overseas,
        } => return public::start(state, &user, urls, goal, *overseas, None).await,
        WorkSteps { id } => return Ok(json!(work::steps(store, &user, id)?)),
        WorkControl {
            id,
            revision,
            control,
        } => return work::control(state, &user, id, *revision, *control).await,
        WorkStart { .. } => {
            let WorkStart { request } = action else {
                unreachable!()
            };
            return Box::pin(work::start(state, request, None)).await;
        }
        Alerts => return Ok(json!(db::alerts(store, &user)?)),
        Acknowledge { id, alert } => {
            db::acknowledge(store, &user, id, alert)?;
            return Ok(Value::Null);
        }
        Schedule { id, minutes } => {
            db::schedule(store, &user, id, *minutes)?;
            return Ok(Value::Null);
        }
        List => {
            let domestic = running(&user, false).await;
            let overseas = running(&user, true).await;
            let bindings = db::bindings(store, &user)?;
            let routes = route::for_publish(state, &user, &bindings)?;
            return Ok(
                json!({"sites":sites,"bindings":bindings,"publishRoutes":routes,"work":work::list(store,&user)?,
                    "running":{"cn":domestic,"global":overseas},
                    "results":db::results(store,&user)?,"jobs":db::jobs(store,&user)?,"proxy":db::proxy(store,&user)?,
                    "installed":runtime::executable().is_some()}),
            );
        }
        Close { global } => {
            let mut guard = slot(*global).write().await;
            ensure!(owner(state) == user, "当前 LOOP 用户已变更");
            for b in db::bindings(store, &user)? {
                if b.interval_min > 0
                    && sites
                        .iter()
                        .any(|s| s.id == b.platform && s.global == *global)
                {
                    db::schedule(store, &user, &b.id, 0)?;
                }
            }
            work::pause_region(state, &user, *global)?;
            close_region(&mut guard).await;
            return Ok(Value::Null);
        }
        SetProxy { value } => {
            let value = if value.trim().is_empty() {
                String::new()
            } else {
                runtime::proxy(value)?
            };
            let mut guard = GLOBAL.write().await;
            ensure!(owner(state) == user, "当前 LOOP 用户已变更");
            work::pause_region(state, &user, true)?;
            close_region(&mut guard).await;
            db::set_proxy(store, &user, &value)?;
            return Ok(Value::Null);
        }
        TestProxy => {
            return test_proxy(instance(state, &user, true, 0, &mut lease(true, 0).await).await?)
                .await;
        }

        Separate { id, handle } => {
            db::separate(store, &user, id, handle)?;
            return Ok(Value::Null);
        }
        Unbind { id } => {
            db::unbind(store, &user, id)?;
            return Ok(Value::Null);
        }
        _ => {}
    }
    let bindings = db::bindings(store, &user)?;
    let binding = |id: &str| {
        bindings
            .iter()
            .find(|b| b.id == id && b.valid)
            .ok_or_else(|| anyhow!("绑定已变更，请重新确认"))
    };
    if let Check { id } | Collect { id } = &action {
        let bound = binding(id)?;
        let site = sites
            .iter()
            .find(|s| s.id == bound.platform)
            .ok_or_else(|| anyhow!("平台已变更"))?;
        check::check_now(state, &user, bound, site, matches!(action, Collect { .. })).await?;
        return Ok(Value::Null);
    }
    if let Recover { task } | ConfirmLink { task, .. } = &action {
        let row = db::results(store, &user)?
            .into_iter()
            .find(|r| r.task == *task)
            .ok_or_else(|| anyhow!("未找到提交记录"))?;
        if let ConfirmLink { url, .. } = &action {
            let canonical = follow::canonical(&row.platform, url)
                .ok_or_else(|| anyhow!("请输入该平台的作品永久链接"))?;
            db::link_result(store, &user, task, Some(&canonical), true)?;
        } else {
            let bound = binding(&row.binding)?;
            let site = sites
                .iter()
                .find(|s| s.id == row.platform)
                .ok_or_else(|| anyhow!("平台已变更"))?;
            let mut lock = lease(site.global, bound.profile).await;
            let b = instance(state, &user, site.global, bound.profile, &mut lock).await?;
            follow::recover(state, &user, b, site, bound, &row).await?;
        }
        return Ok(Value::Null);
    }
    let job = if let Prepare { task } | Fill { task } | Resolve { task, .. } = &action {
        Some(
            db::jobs(store, &user)?
                .into_iter()
                .find(|j| &j.task == task)
                .ok_or_else(|| anyhow!("未找到待核实任务"))?,
        )
    } else {
        None
    };
    let platform = match &action {
        Open { platform, .. }
        | Watch { platform, .. }
        | Add { platform, .. }
        | Probe { platform, .. }
        | Bind { platform, .. } => platform,
        CorrectXhsIdentity { id, .. }
        | Associate { id, .. }
        | Analytics { id }
        | Read { id }
        | Save { id, .. } => &binding(id)?.platform,
        Prepare { .. } | Fill { .. } | Resolve { .. } => &job.as_ref().unwrap().platform,
        _ => unreachable!(),
    };
    let site = sites
        .iter()
        .find(|s| s.id == platform)
        .ok_or_else(|| anyhow!("该平台未开放浏览器功能"))?;
    // Only login flows select a profile. All subsequent work uses the pinned binding.
    let profile = match &action {
        Open { profile, .. }
        | Watch { profile, .. }
        | Probe { profile, .. }
        | Add { profile, .. }
        | Bind { profile, .. } => {
            let next = bindings
                .iter()
                .filter(|b| b.platform == site.id)
                .map(|b| b.profile.saturating_add(1))
                .max()
                .unwrap_or(0);
            ensure!(*profile <= next, "登录环境已变化，请重新选择");
            *profile
        }
        CorrectXhsIdentity { id, .. }
        | Associate { id, .. }
        | Analytics { id }
        | Read { id }
        | Save { id, .. } => binding(id)?.profile,
        Prepare { .. } | Fill { .. } | Resolve { .. } => {
            let id = job
                .as_ref()
                .and_then(|j| j.post.browser_binding.as_deref())
                .unwrap_or_default();
            bindings
                .iter()
                .find(|b| b.id == id && b.platform == site.id)
                .ok_or_else(|| anyhow!("发布账号已变化"))?
                .profile
        }
        _ => unreachable!(),
    };
    let mut lock = lease(site.global, profile).await;
    // Resolving a pending upload must work even if the browser or proxy is offline.
    if let Resolve { task, published } = &action {
        ensure!(owner(state) == user, "当前 LOOP 用户已变更");
        db::resolve(store, &user, task, *published)?;
        crate::phone_task_cmds::refresh(&state.engine.bus, store, task);
        if *published
            && let Some(b) = lock.browser.as_mut().filter(|b| b.owner == user)
            && let Some(row) = db::results(store, &user)?
                .into_iter()
                .find(|r| r.task == *task)
            && let Ok(bound) = binding(&row.binding)
        {
            // Committing a user confirmation must not depend on a live or open tab.
            let _ = follow::from_tab(state, &user, b, site, bound, &row).await;
        }
        return Ok(Value::Null);
    }
    if let Watch { .. } = action {
        ensure!(owner(state) == user, "当前 LOOP 用户已变化");
        let Some(browser) = lock.browser.as_mut().filter(|v| v.owner == user) else {
            return Ok(json!({"status":"closed"}));
        };
        if !browser.alive() {
            return Ok(json!({"status":"closed"}));
        }
        let bound = bindings
            .iter()
            .find(|x| x.platform == site.id && x.profile == profile);
        // Compare only after resolving all open creator tabs. A conflicting tab
        // must produce "ambiguous", never a candidate for a change of ID.
        let review = site.id == "xhs" && bound.is_some_and(|x| x.standalone);
        let expected = bound
            .filter(|_| !review)
            .map_or("", |x| x.identity.as_str());
        let mut data = inspect_login(browser, site, expected)
            .await
            .unwrap_or_else(|_| json!({"status":"closed"}));
        ensure!(owner(state) == user, "当前 LOOP 用户已变化");
        if let Some(binding) = bound
            && matches!(data["status"].as_str(), Some("online" | "mismatch"))
        {
            if review {
                let (status, _) = check::record_inspection(state, &user, binding, &data)?;
                data["status"] = json!(status);
            } else {
                verify(state, &user, binding, &data)?;
            }
        }
        return Ok(data);
    }
    let b = instance(state, &user, site.global, profile, &mut lock).await?;
    match action {
        Open { .. } => b.login(site.id, site.home).await?,
        CorrectXhsIdentity {
            id,
            previous,
            identity,
        } => {
            let bound = binding(&id)?;
            ensure!(
                site.id == "xhs"
                    && bound.standalone
                    && bound.health == "mismatch"
                    && bound.identity == previous
                    && !identity.is_empty()
                    && identity != previous,
                "账号状态已变化，请重新核对小红书号"
            );
            // The open tab may be stale. Require the same ID on a fresh home
            // page in this profile and on the still-open login page.
            let key = b.background(site.home).await?;
            let home = inspect_tab(b, site, &key, site.home, "probe", "", Value::Null, true).await;
            b.close_background(&key).await;
            let home = home?;
            require_online(&home)?;
            let current = inspect_login(b, site, "").await?;
            require_online(&current)?;
            ensure!(
                current["identity"] == identity && home["identity"] == identity,
                "小红书号已变化或首页未刷新，请刷新创作首页后重新识别"
            );
            ensure!(owner(state) == user, "当前 LOOP 用户已变化");
            db::correct_xhs_identity(store, &user, &id, &previous, &identity)?;
        }
        Probe { .. } => {
            let bound = bindings
                .iter()
                .find(|x| x.platform == site.id && x.profile == profile);
            let data =
                inspect_login(b, site, bound.map(|x| x.identity.as_str()).unwrap_or("")).await?;
            if let Some(x) = bound {
                verify(state, &user, x, &data)?;
            } else {
                require_online(&data)?;
            }
            return Ok(data);
        }
        Associate { id, account } => {
            let bound = binding(&id)?;
            ensure!(bound.standalone, "账号已关联，请刷新");
            let data = inspect_login(b, site, &bound.identity).await?;
            require_online(&data)?;
            verify(state, &user, bound, &data)?;
            ensure!(owner(state) == user, "当前 LOOP 用户已变更");
            db::associate(store, &user, &id, &account, &bound.identity)?;
        }
        Bind { .. } | Add { .. } => {
            let (platform, identity, account, handle) = match action {
                Bind {
                    platform,
                    identity,
                    account,
                    ..
                } => (platform, identity, Some(account), String::new()),
                Add {
                    platform,
                    identity,
                    handle,
                    ..
                } => (platform, identity, None, handle),
                _ => unreachable!(),
            };
            let data = inspect_login(b, site, identity.trim()).await?;
            require_online(&data)?;
            let detected = data["identity"]
                .as_str()
                .ok_or_else(|| anyhow!("未识别身份"))?;
            ensure!(
                !identity.trim().is_empty() && identity.trim().trim_start_matches('@') == detected,
                "请核对官网唯一标识"
            );
            ensure!(owner(state) == user, "当前 LOOP 用户已变更");
            let id = if let Some(account) = account {
                db::bind_in_profile(store, &user, &platform, &account, detected, profile)?
            } else {
                db::add_browser_account_in_profile(
                    store, &user, &platform, detected, &handle, profile,
                )?
            };
            if let Some(bound) = db::bindings(store, &user)?.iter().find(|x| x.id == id) {
                verify(state, &user, bound, &data)?;
            }
        }
        Analytics { id } => b.open(&id, &metrics_url(site, binding(&id)?)).await?,
        Read { id } => {
            let x = binding(&id)?;
            let v = inspect_tab(
                b,
                site,
                &id,
                site.metrics,
                "metrics",
                &x.identity,
                Value::Null,
                false,
            )
            .await?;
            verify(state, &user, x, &v)?;
            return Ok(v["metrics"].clone());
        }
        Save { id, scope, metrics } => {
            let x = binding(&id)?;
            let v = inspect_tab(
                b,
                site,
                &id,
                site.metrics,
                "metrics",
                &x.identity,
                Value::Null,
                false,
            )
            .await?;
            verify(state, &user, x, &v)?;
            let current = &v["metrics"];
            ensure!(
                metrics
                    .iter()
                    .all(|(k, v)| KEYS.contains(&k.as_str()) && current[k] == *v),
                "网页数据已变更，请重新读取"
            );
            db::sample(store, &id, &binding(&id)?.account_id, &scope, &metrics)?;
        }
        Prepare { task } => {
            let j = job.unwrap();
            binding(j.post.browser_binding.as_deref().unwrap_or_default())?;
            if b.focus(&task).await? {
                return Ok(json!("已回到原发布页，请核对当前内容和登录身份。"));
            }
            if j.attempted {
                b.open(&task, site.home).await?;
                return Ok(json!(
                    "原发布页已关闭，已打开官网。请先查草稿和发布记录，勿重复上传。"
                ));
            }
            let url = if site.id == "xhs" {
                if loop_core::sma::media_kind(&j.post.files) == "video" {
                    "https://creator.xiaohongshu.com/publish/publish?source=official&target=video"
                } else {
                    "https://creator.xiaohongshu.com/publish/publish?source=official&target=image"
                }
            } else {
                site.publish
            };
            b.open(&task, url).await?;
            return Ok(json!(format!(
                "{}。核对当前账号后回到 LOOP 辅助填写。",
                site.guide()
            )));
        }
        Fill { task } => {
            let j = job.unwrap();
            let bound = binding(j.post.browser_binding.as_deref().unwrap_or_default())?;
            ensure!(!j.attempted, "已经尝试填写，请手动核实");
            let media = json!({"count":j.post.files.len(),"video":loop_core::sma::media_kind(&j.post.files)=="video"});
            let data = inspect_tab(
                b,
                site,
                &task,
                site.publish,
                "ready",
                &bound.identity,
                media,
                false,
            )
            .await?;
            if data["status"] == "notComposer" {
                bail!(match data["reason"].as_str() {
                    Some("multiple") => "发现多个发布区，请只保留本次使用的编辑区",
                    Some("complex") => "页面结构过于复杂，请在官网手动填写",
                    _ => "请先打开此平台的发布编辑区",
                });
            }
            verify(state, &user, bound, &data)?;
            if data["ready"] != true {
                bail!(match data["reason"].as_str() {
                    Some("occupied") => "发布区已有草稿、素材或多个输入框，请先核对",
                    Some("file") => "未找到唯一匹配的上传框，请核对图文或视频类型",
                    _ => "正文编辑区尚未就绪，请等待网页加载后再试",
                });
            }
            let session = b.attach(&task).await?;
            let result = async {
                db::claim(store, &user, &task)?;
                fill(b, &session, site, &bound.identity, &j.post).await
            }
            .await;
            b.detach(&session).await;
            return Ok(json!(result?));
        }
        _ => bail!("不支持该操作"),
    }
    Ok(Value::Null)
}
#[tauri::command]
pub async fn loop_browser(
    state: tauri::State<'_, AppState>,
    action: Action,
) -> Result<Value, String> {
    let changed = matches!(
        &action,
        Action::Schedule { .. }
            | Action::Check { .. }
            | Action::Collect { .. }
            | Action::Probe { .. }
            | Action::Read { .. }
            | Action::Acknowledge { .. }
            | Action::Recover { .. }
            | Action::ConfirmLink { .. }
            | Action::SetProxy { .. }
            | Action::Add { .. }
            | Action::Bind { .. }
            | Action::Associate { .. }
            | Action::CorrectXhsIdentity { .. }
            | Action::Separate { .. }
            | Action::Unbind { .. }
            | Action::Save { .. }
            | Action::Fill { .. }
            | Action::Resolve { .. }
    );
    let result = execute(&state, action, SITES)
        .await
        .map_err(|e| e.to_string());
    if changed {
        state.engine.bus.emit("changed", ());
    }
    result
}

#[cfg(test)]
mod tests;
