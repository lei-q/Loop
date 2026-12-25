import { useSessionDraft } from "../useSessionDraft";
import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { AccountView, loop, schedText, SkillCard, TRUST } from "../api";
import type { Ctx } from "../LoopApp";
import { platformName } from "./Platform";
import { Logo } from "./Logo";
import { Sheet } from "./Sheet";
import { startTeach, useTeach } from "./Teach";
import { Icon } from "./icons";

export type NewKind = "rep" | "pub" | "watch" | "teach";

const FREQ: [string, string][] = [
  ["", "默认节奏"],
  ["every 2h jitter 15m", "每 2 小时"],
  ["at 07:30,19:30 jitter 10m", "每天 07:30、19:30"],
  ["at 09:00 jitter 20m", "每天 09:00"],
  ["at 12:00,18:00 jitter 40m", "每天 12:00、18:00"],
  ["manual", "只这一次"],
];

// 专用的流程和发布设置。自然语言委托从对话进入。
export function NewTask({ ctx, kind: k0 = "rep", skill: s0, onClose }: { ctx: Ctx; kind?: NewKind; skill?: string; onClose: () => void }) {
  const kind = k0;
  const [extra,setExtra]=useState(false);
  const [skills, setSkills] = useState<SkillCard[]>([]);
  const [allAccounts, setAccounts] = useState<AccountView[]>([]);
  const [skill, setSkill] = useState<string | undefined>(s0);
  const [accts, setAccts] = useState<string[]>([]);
  const [freq, setFreq] = useState("");
  const [trust, setTrust] = useState<string | null>(null);
  const [topics, setTopics] = useState("");
  const [seconds, setSeconds] = useState<string>();
  const [drafts,save]=useSessionDraft<Record<string,{want:string;files:string[]}>>("post-composer",{});
  const owner=accts[0] ?? "";
  const {want,files}=drafts[owner] ?? {want:"",files:[]};
  const setWant=(text:string)=>save({...drafts,[owner]:{want:text,files}});
  const setFiles=(paths:string[])=>save({...drafts,[owner]:{want,files:paths}});
  const [busy, setBusy] = useState(false);
  const teach = useTeach();
  const teachable = ctx.phones.filter((p) => !p.cloud);
  const [teachPhone, setTeachPhone] = useState<string | undefined>(teachable.length === 1 ? teachable[0].id : undefined);

  useEffect(() => {
    loop.skills("").then(setSkills).catch(() => {});
    loop.accounts().then(setAccounts).catch(() => {});
  }, []);

  const repeatable = skills.filter((s) => !s.id.endsWith(".publish"));
  const cur = skills.find((s) => s.id === skill);
  const platform = cur?.id.endsWith(".profile_sync") ? cur.id.split(".")[0] : "xhs";
  const accounts = allAccounts.filter(a => a.platform === platform);
  useEffect(() => {
    const eligible = allAccounts.filter(a => a.platform === platform);
    setAccts(eligible.length === 1 ? [eligible[0].id] : []);
  }, [allAccounts, platform]);
  const isWarmup = cur?.id.endsWith(".warmup");
  const [useSma, setUseSma] = useState(false);
  const canTime = !!ctx.sma.state?.phase && kind === "rep" && cur?.id === "xhs.warmup" && !topics.trim();
  const pure = canTime && useSma;
  const browseSeconds = seconds ?? "600";
  const validTime = /^\d+$/.test(browseSeconds) && Number(browseSeconds) >= 10 && Number(browseSeconds) <= 1800;
  const pureSpec = ctx.sma.specs.find((spec) => spec.platform === "xhs" && spec.intent === "browse" && spec.browse);
  const needsSetup = pure && (!pureSpec || !ctx.sma.state?.ready || !ctx.sma.state.scripts.includes(pureSpec.id));

  const toggle = (id: string) => setAccts(kind === "pub" ? [id] : accts.includes(id) ? accts.filter((x) => x !== id) : [...accts, id]);
  const pickFiles = async () => {
    const r = await open({ multiple: true, filters: [{ name: "图片", extensions: ["jpg", "jpeg", "png", "webp"] }] });
    if (r) setFiles(Array.isArray(r) ? r : [r]);
  };

  const go = async () => {
    if (kind === "teach") {
      if (!teachPhone) return;
      setBusy(true);
      await startTeach(ctx, teachPhone);
      setBusy(false);
      onClose();
      return;
    }
    setBusy(true);
    try {
      if (kind === "pub") {
        const a = accts[0];
        const r = await loop.newPost(a, want, files);
        save({...drafts,[a]:{want:"",files:[]}});
        ctx.toast(`Loop 写好了文案 · 等你确认 · ¥${(r.costCny ?? 0).toFixed(3)}`);
        ctx.go({ page: "acct", id: a, tab: "content" });
      } else {
        if (!cur) return;
        const params = pure ? { run_seconds: Number(browseSeconds) } : isWarmup && topics.trim() ? { topics: topics.split(/[、,，;；\s]+/).filter(Boolean) } : null;
        const schedule = freq || cur.schedule;
        for (const a of accts) {
          if(schedule==="manual") await loop.runSkillNow(cur.id,accounts.find(x=>x.id===a)!.phoneId,a,pure ? {run_seconds:browseSeconds} : params ? {topics} : {});
          else if (pure) await loop.assign(a,`sma.${pureSpec!.id}`,schedule,null,params,extra && schedule.startsWith("at "));
          else await loop.assign(a,cur.id,schedule,trust ?? cur.trust,params,extra && schedule.startsWith("at "));
        }
        ctx.toast("已提交 "+accts.length+" 个账号的安排");
        ctx.go({ page: "acct", id: accts[0], tab: "jobs" });
      }
      ctx.refresh();
      onClose();
    } catch (e) {
      ctx.toast(String(e), true);
    } finally {
      setBusy(false);
    }
  };

  const ready = kind === "teach" ? !!teachPhone && !teach.phoneId : kind === "pub" ? accts.length === 1 && files.length > 0 : !!cur && accts.length > 0 && (!pure || (validTime && !needsSetup));
  const note = kind === "teach"
    ? "示范时这部手机由你操作，Loop 在它上面的事会暂停"
    : kind === "pub"
    ? "素材会推到这部手机的相册「Loop」文件夹，只给这个号用"
    : "同一个号已经在做这件事时，Loop 会更新节奏，不会重复执行";

  return (
    <Sheet
      icon={<Icon name="plus" size={19}/>}
      title={kind==="pub" ? "新建小红书图文" : kind==="teach" ? "手机示范" : "配置流程"}
      sub="请核对目标账号与执行范围"
      onClose={onClose}
      foot={<>
        <span className="nt">{note}</span><span className="sp" />
        <button className="btn gh" onClick={onClose}>取消</button>
        <button className="btn pri" disabled={!ready || busy} onClick={go}>{busy ? (kind === "pub" ? "Loop 在写…" : "…") : kind === "teach" ? "开始示范" : "交给 Loop"}</button>
      </>}
    >
      {kind === "rep" && (
        <>
          <div className="step">
            <div className="lab">{cur && !skill ? "Loop 找到了能用的流程" : "用哪个流程"}<small>都是「社媒运营」里的可用流程</small></div>
            <div style={{ display: "grid", gap: 8 }}>
              {(cur ? [cur, ...repeatable.filter((s) => s.id !== cur.id)] : repeatable).map((s) => (
                <div key={s.id} className={`match ${cur?.id === s.id ? "on" : ""}`} onClick={() => setSkill(s.id)}>
                  <span className="sq" style={{ width: 30, height: 30, borderRadius: 9, background: "var(--panel2)", display: "grid", placeItems: "center" }}><Icon name="spark" size={16}/></span>
                  <div style={{ minWidth: 0 }}>
                    <div className="t1">{s.title} {s.runs30d > 0 && <span className="st ok">{Math.round((s.ok30d / s.runs30d) * 100)}%</span>}</div>
                    <div className="t2">{s.about.slice(0, 64)}{s.about.length > 64 ? "…" : ""}</div>
                  </div>
                  <span className="dim" style={{ marginLeft: "auto", fontSize: 12, whiteSpace: "nowrap" }}>{schedText(s.schedule)}</span>
                </div>
              ))}
            </div>
          </div>
        </>
      )}

      {kind === "pub" && (
        <div className="step">
          <div className="lab">内容<small>图片 + 一句话说想发什么，Loop 按人设写标题和正文</small></div>
          {!owner ? <p className="dim">先在下方选择账号，再添加选题和图片。</p> : <div className="upl">
            {files.slice(0, 4).map((f) => <div key={f} className="f" title={f}>{f.split(/[\\/]/).pop()?.slice(0, 10)}</div>)}
            {files.length > 4 && <div className="f">+{files.length - 4}</div>}
            <button className="add" onClick={pickFiles} aria-label="添加文件"><Icon name="plus" size={19}/></button>
            <textarea value={want} onChange={(e) => setWant(e.target.value)} placeholder="例如：周末去山里走走，河山大好" />
          </div>}
        </div>
      )}

      {kind === "teach" && (
        <>
          <div className="step">
            <div className="lab">在哪部手机上做<small>USB / 无线连接的手机；云手机这一版还不能示范</small></div>
            <div className="pick">
              {teachable.map((p) => (
                <button key={p.id} className={`pk ${teachPhone === p.id ? "on" : ""}`} onClick={() => setTeachPhone(p.id)}>
                  <span className="ck">{teachPhone === p.id ? <Icon name="check" size={13}/> : null}</span>{p.name}<span className={`rg ${p.region}`}>{p.region === "cn" ? "国内" : "海外"}</span>
                </button>
              ))}
              {teachable.length === 0 && <span className="dim">没有能示范的手机，先添加一部 USB 或无线连接的手机</span>}
            </div>
          </div>
          <div className="step">
            <div className="lab">怎么示范</div>
            <ol className="teach-how">
              <li>先把手机停在要开始的地方：桌面，或 App 的首页。</li>
              <li>点「开始示范」，在手机画面上像平时一样做一遍。每一步做完，等面板显示「看清了」再做下一步。</li>
              <li>做完点「完成示范」，起个名字，Loop 把它存成流程，再交给一个号按时做。</li>
            </ol>
          </div>
          {teach.phoneId && <div className="teach-warn">已经有一个示范在进行，先在示范面板里完成或放弃它。</div>}
        </>
      )}

      {kind !== "teach" && <div className="step">
        <div className="lab">交给哪{kind === "pub" ? "个" : "些"}号<small>账号在哪部手机上，就在那部手机上做</small></div>
        <div className="pick">
          {accounts.map((a) => {
            const p = ctx.phones.find((x) => x.id === a.phoneId);
            const on = accts.includes(a.id);
            return (
              <button key={a.id} className={`pk ${on ? "on" : ""}`} onClick={() => toggle(a.id)}>
                <span className="ck">{on ? <Icon name="check" size={13}/> : null}</span>{a.handle}
                {p && <span className={`rg ${p.region}`}>{p.name}</span>}
              </button>
            );
          })}
          {accounts.length === 0 && <span className="dim">还没有{platformName(platform)}账号，先在「账号」里添加</span>}
        </div>
      </div>}

      {kind === "rep" && cur && (
        <>
          <div className="step">
            <div className="lab">多久一次<small>默认：{schedText(cur.schedule)}；夜间休息时不做</small></div>
            <div className="pick">
              {FREQ.map(([v, l]) => <button key={v} className={`pk ${freq === v ? "on" : ""}`} onClick={() => setFreq(v)}><span className="ck">{freq === v ? <Icon name="check" size={13}/> : null}</span>{l}</button>)}
            </div>
          </div>
          {!pure && cur.commits.length > 0 && (
            <div className="step">
              <div className="lab">交给它到什么程度<small>发送、点赞这类提交，没放行就点不下去</small></div>
              <div className="pick">
                {(["confirm", "sample", "auto"] as const).map((t) => (
                  <button key={t} className={`pk ${(trust ?? cur.trust) === t ? "on" : ""}`} onClick={() => setTrust(t)}><span className="ck">{(trust ?? cur.trust) === t ? <Icon name="check" size={13}/> : null}</span>{TRUST[t]}</button>
                ))}
              </div>
            </div>
          )}
          {isWarmup && (
            <div className="step">
              <div className="lab">刷什么<small>多个话题用顿号分开</small></div>
              <input className="tin" value={topics} onChange={(e) => setTopics(e.target.value)} placeholder="留空只刷推荐流；填关键词按话题浏览" />
              {canTime && <label><input type="checkbox" checked={useSma} onChange={e => setUseSma(e.target.checked)}/> 用 SMA 限时浏览</label>}
              {pure && <>
                <div className="lab" style={{ marginTop: 12 }}>SMA 纯浏览<small>每次 10–1800 秒，不点赞、不关注、不收藏</small></div>
                <input className="tin" aria-label="每次纯浏览秒数" type="number" min={10} max={1800} value={browseSeconds} onChange={e => setSeconds(e.target.value)} />
                {!validTime && <p className="down">请填写 10 到 1800 之间的整数秒数。</p>}
                {needsSetup && <div className="sma-inline" style={{ marginTop: 8 }}>请在插件设置中检查 SMA 环境。<button className="btn sm" onClick={ctx.openSma}>查看环境</button></div>}
              </>}
            </div>
          )}
        </>
      )}

      {kind==="rep" && (freq || cur?.schedule)?.startsWith("at ") && <label><input type="checkbox" checked={extra} onChange={e=>setExtra(e.target.checked)}/> 现在额外执行一次</label>}
      <div className="dirn">
        <span className="ava"><Logo size={14} /></span>
        <span>
          {kind === "teach"
            ? <><b style={{ color: "var(--fg)", fontWeight: 500 }}>Loop：</b>你做，我看着记。每一步我会认出你点的是哪个按钮（按文字或描述），以后界面变了、认不出来，我再用视觉模型按你示范时的样子去找。</>
            : kind === "pub"
            ? <><b style={{ color: "var(--fg)", fontWeight: 500 }}>Loop：</b>我先按这个号的人设写标题和正文，你在「账号 · 内容」里改好、确认后才发；同一部手机上的发布会自动错开 20 分钟。</>
            : cur
              ? <><b style={{ color: "var(--fg)", fontWeight: 500 }}>Loop：</b>用「{pure ? `SMA 纯浏览 · 每次 ${browseSeconds} 秒` : cur.title}」流程，{(freq||cur.schedule) === "manual" ? "现在只做一次" : schedText(freq || cur.schedule) + ((freq||cur.schedule).startsWith("every")?"，现在开始首轮":"，按手机当地时间执行")}。{!pure && cur.commits.length > 0 ? `${TRUST[trust ?? cur.trust]}；` : ""}验证码、登录这类事永远停下来叫你。</>
              : "说一句想要的结果，或直接选一个流程。"}
        </span>
      </div>
    </Sheet>
  );
}
