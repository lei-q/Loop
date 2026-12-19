import { useEffect, useMemo, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { AccountView, loop, schedText, SkillCard, TRUST } from "../api";
import type { Ctx } from "../LoopApp";
import { Logo } from "./Logo";
import { Sheet } from "./Sheet";
import { startTeach, useTeach } from "./Teach";

export type NewKind = "rep" | "pub" | "watch" | "teach";

const KINDS: [NewKind, string, string, string, string, boolean][] = [
  ["rep", "↻", "重复的事", "每天 / 每隔一阵做一遍", "var(--mint)", true],
  ["pub", "↑", "发布内容", "给 Loop 素材，按人设发", "var(--blue)", true],
  ["watch", "⚡", "盯着某件事", "当……发生时，就……（之后开放）", "var(--violet)", false],
  ["teach", "●", "示范给它看", "它不会的，做一遍教它", "var(--red)", true],
];

const FREQ: [string, string][] = [
  ["", "默认节奏"],
  ["every 2h jitter 15m", "每 2 小时"],
  ["at 07:30,19:30 jitter 10m", "每天 07:30、19:30"],
  ["at 09:00 jitter 20m", "每天 09:00"],
  ["at 12:00,18:00 jitter 40m", "每天 12:00、18:00"],
  ["manual", "只这一次"],
];

/**
 * 交代一件事 (prototype `#newSheet`): say what you want, Loop matches a skill, picks the account
 * (and so the phone), and adds it to that account's「它在做的事」. 发布 writes the caption here and
 * sends you to the account's 内容 tab to confirm.
 */
export function NewTask({ ctx, kind: k0 = "rep", skill: s0, onClose }: { ctx: Ctx; kind?: NewKind; skill?: string; onClose: () => void }) {
  const [kind, setKind] = useState<NewKind>(k0);
  const [skills, setSkills] = useState<SkillCard[]>([]);
  const [accounts, setAccounts] = useState<AccountView[]>([]);
  const [want, setWant] = useState("");
  const [skill, setSkill] = useState<string | undefined>(s0);
  const [accts, setAccts] = useState<string[]>([]);
  const [freq, setFreq] = useState("");
  const [trust, setTrust] = useState<string | null>(null);
  const [topics, setTopics] = useState("");
  const [seconds, setSeconds] = useState<string>();
  const [files, setFiles] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const teach = useTeach();
  const teachable = ctx.phones.filter((p) => !p.cloud);
  const [teachPhone, setTeachPhone] = useState<string | undefined>(teachable.length === 1 ? teachable[0].id : undefined);

  useEffect(() => {
    loop.skills("").then(setSkills).catch(() => {});
    loop.accounts().then((list) => { const a = list.filter(x => x.platform === "xhs"); setAccounts(a); if (a.length === 1) setAccts([a[0].id]); }).catch(() => {});
  }, []);

  // Match the request to a skill by its title / description words.
  const repeatable = skills.filter((s) => !s.id.endsWith(".publish"));
  const matched = useMemo(() => {
    if (!want.trim()) return undefined;
    const w = want.toLowerCase();
    const score = (s: SkillCard) => {
      const keys: Record<string, string[]> = {
        reply_comments: ["评论", "回复", "回"],
        read_stats: ["数据", "粉丝", "涨", "读"],
        warmup: ["养号", "浏览", "刷", "点赞", "关注"],
        morning_check: ["登录", "检查", "晨检", "异常"],
      };
      return (keys[s.id.split(".").pop() ?? ""] ?? []).filter((x) => w.includes(x)).length + (w.includes(s.title) ? 3 : 0);
    };
    return [...repeatable].sort((a, b) => score(b) - score(a)).find((s) => score(s) > 0)?.id;
  }, [want, skills]);
  const cur = skills.find((s) => s.id === (skill ?? matched));
  const isWarmup = cur?.id.endsWith(".warmup");
  const pure = kind === "rep" && cur?.id === "xhs.warmup" && !topics.trim();
  const duration = want.match(/(?:浏览|刷|养号)[^，。；\d]{0,12}(\d+)\s*(分钟|秒)/);
  const browseSeconds = seconds ?? (duration ? String(Number(duration[1]) * (duration[2] === "分钟" ? 60 : 1)) : "600");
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
        ctx.toast(`Loop 写好了文案 · 等你确认 · ¥${(r.costCny ?? 0).toFixed(3)}`);
        ctx.go({ page: "acct", id: a, tab: "content" });
      } else {
        if (!cur) return;
        const params = pure ? { run_seconds: Number(browseSeconds) } : isWarmup && topics.trim() ? { topics: topics.split(/[、,，;；\s]+/).filter(Boolean) } : null;
        // Handing it over also runs it once now, so the user sees it work (night rest doesn't apply).
        for (const a of accts) await loop.assign(a, pure ? `sma.${pureSpec!.id}` : cur.id, freq, pure ? null : trust, params, true);
        ctx.toast(`已交给${accts.length > 1 ? ` ${accts.length} 个号` : "这个号"} · ${cur.title}马上先做一次`);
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
      icon={<span>＋</span>}
      title="交代一件事"
      sub="说清楚想要的结果，Loop 会匹配流程、选手机和账号"
      onClose={onClose}
      foot={<>
        <span className="nt">{note}</span><span className="sp" />
        <button className="btn gh" onClick={onClose}>取消</button>
        <button className="btn pri" disabled={!ready || busy} onClick={go}>{busy ? (kind === "pub" ? "Loop 在写…" : "…") : kind === "teach" ? "开始示范" : "交给 Loop"}</button>
      </>}
    >
      <div className="kind">
        {KINDS.map(([k, i, b, s, c, on]) => (
          <button key={k} className={`kd ${kind === k ? "on" : ""} ${on ? "" : "off"}`} onClick={() => on && setKind(k)} title={on ? "" : "这一版还没有"}>
            <span className="ic2" style={{ color: c, background: `color-mix(in srgb, ${c} 14%, transparent)` }}>{i}</span>
            <b>{b}</b><span>{s}</span>
          </button>
        ))}
      </div>

      {kind === "rep" && (
        <>
          <div className="step">
            <div className="lab">要做什么</div>
            <input className="tin" autoFocus value={want} onChange={(e) => { setWant(e.target.value); setSeconds(undefined); setSkill(undefined); }} placeholder="例如：每 2 小时把新评论回一遍；每天下午刷 15 分钟同类笔记" />
          </div>
          <div className="step">
            <div className="lab">{cur && !skill ? "Loop 找到了能用的流程" : "用哪个流程"}<small>都是「社媒运营」里的可用流程</small></div>
            <div style={{ display: "grid", gap: 8 }}>
              {(cur ? [cur, ...repeatable.filter((s) => s.id !== cur.id)] : repeatable).map((s) => (
                <div key={s.id} className={`match ${cur?.id === s.id ? "on" : ""}`} onClick={() => setSkill(s.id)}>
                  <span className="sq" style={{ width: 30, height: 30, borderRadius: 9, background: "var(--panel2)", display: "grid", placeItems: "center" }}>✦</span>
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
          <div className="upl">
            {files.slice(0, 4).map((f) => <div key={f} className="f" title={f}>{f.split(/[\\/]/).pop()?.slice(0, 10)}</div>)}
            {files.length > 4 && <div className="f">+{files.length - 4}</div>}
            <button className="add" onClick={pickFiles}>＋</button>
            <textarea value={want} onChange={(e) => setWant(e.target.value)} placeholder="例如：周末去山里走走，河山大好" />
          </div>
        </div>
      )}

      {kind === "teach" && (
        <>
          <div className="step">
            <div className="lab">在哪部手机上做<small>USB / 无线连接的手机；云手机这一版还不能示范</small></div>
            <div className="pick">
              {teachable.map((p) => (
                <button key={p.id} className={`pk ${teachPhone === p.id ? "on" : ""}`} onClick={() => setTeachPhone(p.id)}>
                  <span className="ck">{teachPhone === p.id ? "✓" : ""}</span>{p.name}<span className={`rg ${p.region}`}>{p.region === "cn" ? "国内" : "海外"}</span>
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
                <span className="ck">{on ? "✓" : ""}</span>{a.handle}
                {p && <span className={`rg ${p.region}`}>{p.name}</span>}
              </button>
            );
          })}
          {accounts.length === 0 && <span className="dim">还没有小红书账号，先在「账号」里添加</span>}
        </div>
      </div>}

      {kind === "rep" && cur && (
        <>
          <div className="step">
            <div className="lab">多久一次<small>默认：{schedText(cur.schedule)}；夜间休息时不做</small></div>
            <div className="pick">
              {FREQ.map(([v, l]) => <button key={v} className={`pk ${freq === v ? "on" : ""}`} onClick={() => setFreq(v)}><span className="ck">{freq === v ? "✓" : ""}</span>{l}</button>)}
            </div>
          </div>
          {!pure && cur.commits.length > 0 && (
            <div className="step">
              <div className="lab">交给它到什么程度<small>发送、点赞这类提交，没放行就点不下去</small></div>
              <div className="pick">
                {(["confirm", "sample", "auto"] as const).map((t) => (
                  <button key={t} className={`pk ${(trust ?? cur.trust) === t ? "on" : ""}`} onClick={() => setTrust(t)}><span className="ck">{(trust ?? cur.trust) === t ? "✓" : ""}</span>{TRUST[t]}</button>
                ))}
              </div>
            </div>
          )}
          {isWarmup && (
            <div className="step">
              <div className="lab">刷什么<small>关键词，用顿号分开；每次随机挑一个</small></div>
              <input className="tin" value={topics} onChange={(e) => setTopics(e.target.value)} placeholder="留空只刷推荐流；填关键词按原流程搜索" />
              {pure && <>
                <div className="lab" style={{ marginTop: 12 }}>SMA 纯浏览<small>每次 10–1800 秒，不点赞、不关注、不收藏</small></div>
                <input className="tin" aria-label="每次纯浏览秒数" type="number" min={10} max={1800} value={browseSeconds} onChange={e => setSeconds(e.target.value)} />
                {!validTime && <p className="down">请填写 10 到 1800 之间的整数秒数。</p>}
                {needsSetup && <div className="sma-inline" style={{ marginTop: 8 }}>需要先配置 SMA 环境并导入小红书脚本。<button className="btn sm" onClick={ctx.openSma}>配置 SMA 环境</button></div>}
              </>}
            </div>
          )}
        </>
      )}

      <div className="dirn">
        <span className="ava"><Logo size={14} /></span>
        <span>
          {kind === "teach"
            ? <><b style={{ color: "var(--fg)", fontWeight: 500 }}>Loop：</b>你做，我看着记。每一步我会认出你点的是哪个按钮（按文字或描述），以后界面变了、认不出来，我再用视觉模型按你示范时的样子去找。</>
            : kind === "pub"
            ? <><b style={{ color: "var(--fg)", fontWeight: 500 }}>Loop：</b>我先按这个号的人设写标题和正文，你在「账号 · 内容」里改好、确认后才发；同一部手机上的发布会自动错开 20 分钟。</>
            : cur
              ? <><b style={{ color: "var(--fg)", fontWeight: 500 }}>Loop：</b>用「{pure ? `SMA 纯浏览 · 每次 ${browseSeconds} 秒` : cur.title}」流程，{freq === "manual" ? "现在就做一次" : `现在先做一次，之后${schedText(freq || cur.schedule)}做一遍`}。{!pure && cur.commits.length > 0 ? `${TRUST[trust ?? cur.trust]}；` : ""}验证码、登录这类事永远停下来叫你。</>
              : "说一句想要的结果，或直接选一个流程。"}
        </span>
      </div>
    </Sheet>
  );
}
