import { planTime, publishLabel, wallTime } from "../publishTime";
import { materialName } from "../workspace";
import { AppIcon } from "./Platform";
import { useEffect, useRef, useState } from "react";
import { useSessionDraft } from "../useSessionDraft";
import { type AccountView, type TodayView, loop } from "../api";
import { type Board, type Work, type Plan, type Review, cover, cycle, discussion, phase, stamp } from "../cycle";
import type { Ctx } from "../LoopApp";
import "./cycle.css";
import { userFacingError } from "./userFacing";
import { DeveloperDetails } from "./developerMode";

export type Actions = {
  refresh: () => void;
  toast: (msg: string, err?: boolean) => void;
  talk: (w: Work,mode?:"drawer"|"full") => void;
  phone?: (w: Work) => void;
  trace?: (id: string) => void;
  broadcast?: (w: Work) => void;
  account?: (id: string) => void;
  editGoal?: (id: string) => void;
  inline?: boolean;
  grouped?: boolean;
  expanded?: boolean;
  disabled?: boolean;
  devices?: Record<string, string>;
  publishZone?: (w: Work) => string | null | undefined;
  ops?: boolean;
  install?: () => void;
};
export const desktop = (ctx: Ctx): Actions => ({
  refresh: ctx.refresh,
  toast: ctx.toast,
  talk: (w,mode) => ctx.openChat(discussion(w),mode),
  phone: (w) => ctx.pip(w.phoneId),
  trace: ctx.trace,
  account: (id) => ctx.go({ page: "acct", id }),
  editGoal: (id) => ctx.go({ page: "acct", id, tab: "ov", focus: "account-goal" }),
  ops: ctx.installed.includes("ops"),
  install: ()=>ctx.go({page:"space",id:"ops"}),
  publishZone: w => ctx.today?.accounts.find(x => x.id === w.accountId)?.publishZone
    || ctx.phones.find(p => p.id === w.phoneId)?.timezone,
  devices: Object.fromEntries(ctx.phones.map((p) => [p.id, p.name])),
  broadcast: (w) => ctx.go({ page: "space", id: "broadcast", workId:w.id,sourceAccountId:w.accountId,sourceRevision:w.revision }),
});
function Media({ w, i, remove }: { w: Work; i: number; remove?: () => void }) {
  const [src, set] = useState(""),
    [big, zoom] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    let active = true;
    set("");
    cycle
      .preview(w, i)
      .then((s) => {
        if (active) set(s);
      })
      .catch(() => {
        if (active) set("-");
      });
    return () => {
      active = false;
    };
  }, [w.id, w.files[i], i]);
  useEffect(() => {
    if (big) dialog.current?.showModal();
  }, [big]);
  return (
    <div className="cy-file">
      <button type="button" title={w.files[i]} onClick={() => zoom(true)} disabled={!src || src === "-"}>
        {src && src !== "-" ? <img src={src} alt={w.files[i]} /> : src ? "请在本机核对" : "读取中…"}
        <span>{materialName(w.files[i])}</span>
      </button>
      {remove && <button onClick={remove}>移除</button>}
      {big && (
        <dialog ref={dialog} onClose={() => zoom(false)} onClick={() => dialog.current?.close()}>
          <img src={src} alt={w.files[i]} />
          <button>关闭预览</button>
        </dialog>
      )}
    </div>
  );
}
export function CycleCard({ w, actions: a }: { w: Work; actions: Actions }) {
  const [compact, setCompact] = useState(!a.inline && !a.expanded && w.state === "review" && !w.mode);
  return (
    <article id={"cycle-" + w.id} tabIndex={-1} className="cycle cy-card" data-chat-context data-chat-context-key={"cycle:" + w.id}
      data-chat-context-title={w.title || w.topic || "这项工作"} data-chat-context-evidence={[w.handle, w.topic, w.body, w.error].filter(Boolean).join("\n")}>
      {compact && w.state === "review" ? (
        <div className="cy-meta">
          <b>待审核</b>
          <span>
            {w.handle} · {w.title} · {w.files.length} 份素材
          </span>
          <button onClick={() => setCompact(false)}>审核文案和素材</button>
        </div>
      ) : (
        <Editor key={w.id + "-" + w.revision} w={w} a={a} />
      )}
    </article>
  );
}
function Editor({ w, a }: { w: Work; a: Actions }) {
  const [busy, setBusy] = useState(""),
    [panel, show] = useState("");
  const [text, type] = useState(""),
    [topic, change] = useState(w.topic),
    [brief, supply] = useSessionDraft("cycle.brief." + w.id + "." + w.revision, w.brief);
  const key = "cycle." + w.id + "." + w.revision;
  const [title, setTitle] = useSessionDraft(key + ".title", w.title),
    [body, setBody] = useSessionDraft(key + ".body", w.body),
    [tags, setTags] = useSessionDraft(key + ".tags", w.tags);
  const zone = a.publishZone?.(w) ?? undefined;
  const [at, setAt] = useSessionDraft(key + ".at." + zone, ""),
    [numbers, measure] = useState(["", "", ""]);
  const plan = at ? planTime(at, zone) : null;
  const [proof, verify] = useState("");
  const run = async (label: string, fn: () => Promise<unknown>) => {
    if (busy || a.disabled) return;
    setBusy(label);
    try {
      await fn();
    } catch (e) {
      a.toast(String(e), true);
    } finally {
      setBusy("");
      a.refresh();
    }
  };
  const act = (name: string, fields = {}) => run("保存中", async () => {
    const result = await cycle.act(w, name, fields);
    if (name === "verify" && result.state === "tracking" && result.verification?.trim()) {
      a.toast(`${w.handle} 发出去了，你已核实公开。`);
    }
  });
  const generate = async (current: Work) => {
    if (!current.files.length) current = await cycle.upload(current, await cover(current));
    const result = await cycle.generate(current);
    if (result.state === "waiting") a.toast(result.error || "还需要补充资料", true);
  };
  const { state: s } = w,
    waiting = s === "waiting",
    edit = s === "review" || (s === "approved" && panel === "edit");
  const done = ["reviewed", "declined", "closed"].includes(s);
  const source = a.devices?.[w.phoneId] || w.phoneId;
  const identity = <><AppIcon id={w.platform} size={18}/> {w.handle} · {source}</>;
  const steps = [["idea"],["waiting","generating"],["review"],["approved","preparing","queued"],["verify"],["tracking","reviewed","followup"]];
  const step = steps.findIndex(group=>group.includes(s));
  const later = w.snoozeUntil > Date.now();
  const metrics = w.metrics[w.metrics.length - 1];
  return (
    <>
      <div className="cy-meta">
        <b>{s === "idea" ? "这条值得试试" : phase[s] || s}</b> {!a.grouped && <span>{identity}</span>} <time>{stamp(w.updatedAt)}</time>
      </div>
      {a.inline && step>=0 && <ol className="creation-steps" aria-label="创作进度">
        {["选题","制作","审核","分发","核实","复盘"].map((name,index)=>
          <li key={name} aria-current={step===index?"step":undefined} className={index<step?"done":""}>{name}</li>)}
      </ol>}
      {!a.inline && <h4>{w.title || w.topic}</h4>}
      {w.evidence && <p>{w.evidence}</p>}
      {w.history[0]?.state === "observation" && <small>账号主页 · 采集于 {stamp(w.history[0].at)}</small>}
      {w.error && <div className="cy-caution"><p>{userFacingError(w.error)}</p><DeveloperDetails error={w.error} /></div>}
      {w.candidate && s === "verify" && <p>{w.candidate}</p>}
      {w.lesson && <p>{w.lesson}</p>}
      {metrics && (
        <small>
          {metrics.source} · {stamp(metrics.at)}　赞 {metrics.likes}　收藏 {metrics.saves}　评论 {metrics.comments}
        </small>
      )}
      <fieldset disabled={!!busy || a.disabled}>
        {later ? (
          <div className="cy-line">
            将在 {stamp(w.snoozeUntil)} 提醒<button onClick={() => act("resume")}>现在继续</button>
          </div>
        ) : (
          <>
            {a.ops === false && ["idea", "waiting", "approved"].includes(s) && (
              <p className="cy-caution">
                起草或发布前请先在电脑安装社媒运营空间。
                {a.install && <button onClick={a.install}>管理空间</button>}
              </p>
            )}
            {s==="idea" && a.grouped && <button className="primary" onClick={()=>a.talk(w,"full")}>在对话里创作 </button>}
            {s === "idea" && !a.grouped && (
              <>
                <div className="cy-line">
                  <button
                    className="primary"
                    disabled={a.ops === false}
                    onClick={() => run("制作封面并起草中…", async () => generate(await cycle.act(w, "auto")))}
                  >
                    让 LOOP 自主生成
                  </button>
                  <button onClick={() => act("assist")}>我来配合创作</button>
                </div>
                <small>生成封面和草稿，等你审核。</small>
              </>
            )}
            {waiting && (
              <>
                <p>{w.instructions}</p>
                <label>
                  补充说明
                  <textarea
                    rows={3}
                    placeholder="例如做法、实际经历或必须保留的细节"
                    value={brief}
                    onChange={(e) => supply(e.target.value)}
                  />
                </label>
                <div className="cy-line">
                  <button disabled={w.brief === brief} onClick={() => act("supply", { text: brief })}>
                    保存说明
                  </button>
                  <label className="cy-upload">
                    上传图片
                    <input
                      type="file"
                      accept="image/jpeg,image/png"
                      multiple
                      aria-label="上传图片"
                      onChange={(e) => {
                        const files = Array.from(e.target.files || []);
                        e.target.value = "";
                        void run("保存素材中…", async () => {
                          let current = brief === w.brief ? w : await cycle.act(w, "supply", { text: brief });
                          for (const f of files) current = await cycle.upload(current, f);
                        });
                      }}
                    />
                  </label>
                  <button
                    onClick={() =>
                      run("制作封面中…", async () =>
                        cycle.upload(
                          brief === w.brief ? w : await cycle.act(w, "supply", { text: brief }),
                          await cover(w),
                        ),
                      )
                    }
                  >
                    制作文字封面
                  </button>
                  <small>JPG / PNG · 单张 8 MB 以内</small>
                </div>
              </>
            )}
            {(waiting || edit || s === "approved") && w.files.length > 0 && (
              <div className="cy-media">
                {w.files.map((f, i) => (
                  <Media
                    key={i + f}
                    w={w}
                    i={i}
                    remove={
                      waiting
                        ? () =>
                            run("移除中", async () =>
                              cycle.act(
                                brief === w.brief ? w : await cycle.act(w, "supply", { text: brief }),
                                "remove",
                                { index: i },
                              ),
                            )
                        : undefined
                    }
                  />
                ))}
              </div>
            )}
            {waiting && (
              <div className="cy-line">
                <button
                  className="primary"
                  disabled={!w.files.length || a.ops === false}
                  onClick={() =>
                    run("起草中…", async () =>
                      generate(brief === w.brief ? w : await cycle.act(w, "supply", { text: brief })),
                    )
                  }
                >
                  根据资料起草
                </button>
                {!w.files.length && <small>请上传实拍图片或制作封面。</small>}
              </div>
            )}
            {edit && (
              <>
                <label>
                  标题
                  <input value={title} onChange={(e) => setTitle(e.target.value)} />
                </label>
                <label>
                  正文
                  <textarea value={body} rows={6} onChange={(e) => setBody(e.target.value)} />
                </label>
                <label>
                  话题
                  <input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="#话题" />
                </label>
                <div className="cy-line">
                  <button className="primary" onClick={() => act("approve", { title, body, tags })}>
                    确认内容和素材
                  </button>
                  <button onClick={() => act("edit", { title, body, tags })}>保存草稿</button>
                  <small>此步不会发布</small>
                </div>
              </>
            )}
            {s === "approved" && !edit && (
              <>
                <p className="cy-copy">{[w.body, w.tags].filter(Boolean).join("\n\n")}</p>
                {a.broadcast ? (
                  <div className="cy-line">
                    <button className="primary" onClick={()=>a.broadcast!(w)}>选择平台与时间 </button>
                    <button onClick={()=>show("edit")}>重新编辑</button>
                  </div>
                ) : <>
                <div className="cy-line">
                  <label>
                    发布时间 · {zone || "请先设置账号时区"}
                    <input
                      type="datetime-local"
                      value={at}
                      onChange={(e) => {
                        setAt(e.target.value);
                        show("");
                      }}
                    />
                  </label>
                  {zone && w.suggestedAt && w.suggestedAt > Date.now() && (
                    <button
                      onClick={() => {
                        setAt(wallTime(w.suggestedAt!, zone));
                        show("");
                      }}
                    >
                      用建议时段 {publishLabel(w.suggestedAt, zone)}
                    </button>
                  )}
                  {at && (
                    <button
                      onClick={() => {
                        setAt("");
                        show("");
                      }}
                    >
                      改为尽快
                    </button>
                  )}
                </div>
                <small>
                  留空即尽快执行。建议取自手机当地午间和晚间常用时段，同一手机的发布至少间隔 20 分钟，可能顺延。
                </small>
                <div className="cy-line">
                  {panel !== "publish" && (
                    <button disabled={a.ops === false} className="primary" onClick={() => show("publish")}>
                      核对发布计划
                    </button>
                  )}
                  <button onClick={() => show("edit")}>重新编辑</button>
                </div>
                {panel === "publish" && (
                  <div className="cy-box">
                    <strong>允许公开发布《{w.title}》？</strong>
                    <p>
                      {identity} · {w.files.length} 份素材 · {plan ? plan.error ?? publishLabel(plan.plannedAt!, zone) : "尽快执行"} · 当前版本{" "}
                      {w.revision}
                    </p>
                    <div className="cy-line">
                      <button
                        className="primary"
                        disabled={!!plan && !plan.plannedAt}
                        onClick={() =>
                          run("正在准备手机素材…", async () => {
                            const r = await cycle.schedule(w, plan?.plannedAt ?? null);
                            a.toast("已排期 " + publishLabel(r.plannedAt, zone) + "，完成后需核实公开");
                          })
                        }
                      >
                        确认授权发布
                      </button>
                      <button onClick={() => show("")}>返回</button>
                    </div>
                  </div>
                )}
                </>}
              </>
            )}
            {s === "queued" && (
              <div className="cy-line">
                <span>{w.taskId ? "已交给手机执行" : (w.plannedAt ? publishLabel(w.plannedAt, zone) : "等待排期") + " · 已安排"}，等待执行回执</span>
                {w.contentId && !w.taskId && (
                  <button
                    onClick={() => {
                      if (confirm("取消排期，退回待审核？"))
                        void run("正在取消", () => loop.cancelPost(w.contentId!));
                    }}
                  >
                    取消排期
                  </button>
                )}
              </div>
            )}
            {["verify", "failed"].includes(s) && (
              <>
                <p>请在平台上核对账号、作品和可见范围。执行回执无法证明作品已公开。</p>
                <label>
                  核实依据
                  <input
                    value={proof}
                    onChange={(e) => verify(e.target.value)}
                    placeholder="公开链接，或在平台看到的作品和可见范围"
                  />
                </label>
                <div className="cy-line">
                  {a.phone && <button onClick={() => a.phone!(w)}>查看手机</button>}
                  <button
                    className="primary"
                    disabled={!proof.trim()}
                    onClick={() => act("verify", { text: proof })}
                  >
                    已核实公开
                  </button>
                  {s === "verify" && <>
                    <button onClick={()=>act("moderating")}>审核中 · 1 小时后提醒</button>
                    <details><summary>尚未公开</summary><div className="cy-line">
                      <button onClick={()=>act("notPublic")}>不确定 · 4 小时后提醒</button>
                      <button onClick={()=>act("private",{text:proof})}>仅自己可见</button>
                      <button onClick={()=>act("rejected",{text:proof})}>平台已拒绝</button>
                    </div></details>
                  </>}
                </div>
              </>
            )}
            {["tracking", "reviewed", "followup"].includes(s) && (
              <>
                {w.verification?.trim() && <small>经用户核实 · {w.verification}</small>}
                {s === "tracking" && <p>{a.ops && w.title.trim() ? "等有了新数据，我会试着按标题匹配这篇。匹配不到时可以手动记录。" : "有了新数据，可以在这里补充这篇的表现。"}</p>}
                <details>
                  <summary>补充实际表现</summary>
                  <div className="cy-line">
                    {["赞", "收藏", "评论"].map((label, i) => (
                      <label key={i}>
                        {label}
                        <input
                          type="number"
                          value={numbers[i]}
                          min="0"
                          step="1"
                          onChange={(e) => measure(numbers.map((v, j) => (j === i ? e.target.value : v)))}
                        />
                      </label>
                    ))}
                    <button
                      disabled={!numbers.every((x) => /^\d+$/.test(x))}
                      onClick={() =>
                        act("measure", { likes: +numbers[0], saves: +numbers[1], comments: +numbers[2] })
                      }
                    >
                      记录并复盘
                    </button>
                  </div>
                </details>
              </>
            )}
            <div className="cy-line cy-minor">
              {!a.inline && !(a.grouped && s==="idea") && <button onClick={() => a.talk(w)}>和 Loop 讨论 </button>}
              {["waiting", "review", "approved"].includes(s) && (
                <button onClick={() => show("adjust")}>调整创作方案</button>
              )}
              {["idea", "waiting", "verify", "followup", "alert", "strategy"].includes(s) && (
                <button
                  onClick={() =>
                    run("稍后提醒", async () =>
                      cycle.act(
                        waiting && brief !== w.brief ? await cycle.act(w, "supply", { text: brief }) : w,
                        "later",
                      ),
                    )
                  }
                >
                  4 小时后提醒
                </button>
              )}
              {["idea", "waiting", "review", "approved", "strategy"].includes(s) && (
                <button onClick={() => show("decline")}>暂不采纳</button>
              )}
              {["alert", "failed", "followup", "strategy", "tracking"].includes(s) && (
                <button onClick={() => show("close")}>{s === "tracking" ? "暂不跟进" : "结束跟进"}</button>
              )}
              {a.account && <button onClick={() => a.account!(w.accountId)}>查看账号 </button>}
              {w.runId && a.trace && <button onClick={() => a.trace!(w.runId)}>执行记录 </button>}
            </div>
            {panel === "adjust" && (
              <div className="cy-box">
                <label>
                  重新确定选题
                  <input value={topic} onChange={(e) => change(e.target.value)} />
                </label>
                <div className="cy-line">
                  <button disabled={!topic.trim()} onClick={() => act("adjust", { text: topic })}>
                    保留素材，退回创作
                  </button>
                  <button onClick={() => show("")}>取消</button>
                </div>
                <small>此前的内容确认会失效。修改选题后请核对封面。</small>
              </div>
            )}
            {["decline", "close"].includes(panel) && (
              <div className="cy-box">
                <label>
                  原因或建议（选填）
                  <input
                    value={text}
                    onChange={(e) => type(e.target.value)}
                    placeholder="供下次参考，只结束本次跟进"
                  />
                </label>
                <div className="cy-line">
                  <button onClick={() => act(panel, { text })}>
                    {panel === "close" ? (s === "tracking" ? "确认暂不跟进" : "确认结束") : "本次不采纳"}
                  </button>
                  <button onClick={() => show("")}>返回</button>
                </div>
              </div>
            )}
          </>
        )}
      </fieldset>
      {busy && <p role="status">{busy}</p>}
      <details className="cy-history">
        <summary>
          工作记录 · {w.history.length} {done && w.feedback ? " · 已记录反馈" : ""}
        </summary>
        <p>
          {w.topic}　{w.brief}
        </p>
        {!edit && s !== "approved" && w.body && (
          <p>
            {w.body} {w.tags}
          </p>
        )}
        {!!w.files.length && <p>素材 · {w.files.join("、")}</p>}
        {w.history.map((h, i) => (
          <div key={i}>
            <time>{stamp(h.at)}</time>　{h.note}
          </div>
        ))}
        {w.metrics.map((m, i) => (
          <div key={i}>
            {stamp(m.at)}　{m.source} · {m.likes} 赞 / {m.saves} 藏 / {m.comments} 评
          </div>
        ))}
        {w.feedback && <p>反馈 · {w.feedback}</p>}
        {w.parent && <small>关联原稿 {w.parent}</small>}
        {w.taskId && <small>分发回执 {w.taskId}</small>}
      </details>
    </>
  );
}

function Report({ r, a }: { r: Review; a: Actions }) {
  return (
    <div className="cy-report">
      <strong>
        {r.label} {r.value ?? "暂无"}
        {r.target ? " / " + r.target : ""}
        {r.fresh === false ? "（无新数据）" : ""}
        {r.delta != null ? "　较上次 " + (r.delta > 0 ? "+" : "") + r.delta : ""}
      </strong>
      <small>
        复盘于 {stamp(r.at)} · 主页读于 {stamp(r.readAt)} · 起点 {r.baseline ?? "暂无"}
      </small>
      {r.target!=null && r.target>0 && r.value!=null && <progress aria-label="目标进度" value={r.value} max={r.target}/>}
      <p>{r.strategy}</p>
      <small>{r.action}</small>
      {r.runId && a.trace && <button onClick={() => a.trace!(r.runId)}>查看采集记录</button>}
    </div>
  );
}
const labels: Record<string, string> = {
  followers: "粉丝数",
  engagement: "单篇赞评藏中位数",
  comments: "单篇评论中位数",
  saves: "单篇收藏中位数",
};
function PlanForm({ account: x, p, a }: { account: AccountView; p?: Plan; a: Actions }) {
  const [draft, set] = useState(x.goal ?? p?.goal ?? ""),
    [focus, choose] = useState(p?.focus || "followers");
  const goal = a.editGoal ? (x.goal ?? "") : draft;
  const changed = p && p.goal !== goal;
  const [target, setTarget] = useState(p?.target?.toString() || "");
  const [research, setResearch] = useState(!!p?.research && !changed);
  const [researchWeb, setWeb] = useState(!!p?.researchWeb && !changed);
  const [hours, every] = useState(p?.hours ?? 24),
    [collect, allow] = useState(!!p?.enabled && p.collect && !changed);
  const [busy, wait] = useState(false);
  const save = async (enabled: boolean) => {
    wait(true);
    try {
      await cycle.plan({
        accountId: x.id,
        revision: p?.revision || 0,
        goal,
        focus,
        hours,
        collect,
        research,
        researchWeb: research && researchWeb,
        enabled,
        target: target ? Number(target) : null,
      });
      a.toast(enabled ? "已保存复盘设置" : "计划已暂停");
    } catch (e) {
      a.toast(String(e), true);
    } finally {
      a.refresh();
      wait(false);
    }
  };
  return (
    <fieldset disabled={busy || a.disabled}>
      {a.editGoal ? (!goal || changed) && <div className="cy-line">
        {goal ? <small>账号目标已改为「{goal}」，请确认复盘设置和数据授权。</small>
          : <><small>按指标复盘前，请先在账号概况设置运营目标。</small>
            <button onClick={() => a.editGoal?.(x.id)}>去设置目标</button></>}
      </div> : <label>
        运营目标 · 同步至 {x.handle}
        <input
          value={goal}
          maxLength={500}
          onChange={(e) => set(e.target.value)}
          placeholder="例如一个月内粉丝达到 2000，优先实用教程"
        />
      </label>}
      {(!a.editGoal || goal) && <><div className="cy-line">
        <label>
          跟踪指标
          <select
            value={focus}
            onChange={(e) => {
              choose(e.target.value);
              setTarget("");
            }}
          >
            {Object.entries(labels).map(([v, k]) => (
              <option key={v} value={v}>
                {k}
              </option>
            ))}
          </select>
        </label>
        <label>
          达到后暂停（选填）
          <input
            type="number"
            min="1"
            step="1"
            value={target}
            placeholder="数值"
            onChange={(e) => setTarget(e.target.value)}
          />
        </label>
        <label>
          每隔
          <select value={hours} onChange={(e) => every(+e.target.value)}>
            {[12, 24, 48, 72, 168].map((n) => (
              <option key={n} value={n}>
                {n < 24 ? n + " 小时" : n / 24 + " 天"}
              </option>
            ))}
          </select>
        </label>
      </div>
      <label className="cy-consent">
        <input type="checkbox" checked={collect} onChange={(e) => allow(e.target.checked)} />
        允许每轮用绑定手机读取此账号数据，可能产生模型费用
      </label>
      <label className="cy-consent">
        <input type="checkbox" checked={research} onChange={e => setResearch(e.target.checked)} />
        主动研究 · 遇到新数据、反馈或复查到期，用对话模型分析本号资料，计入模型预算
      </label>
      {research && <label className="cy-consent">
        <input type="checkbox" checked={researchWeb} onChange={e => setWeb(e.target.checked)} />
        需要对照时允许检索公开网页，受设置中「后台联网研究」控制
      </label>}
      <small>
        {collect ? "已有采集时会避开重复执行，连续失败或绑定变化时暂停。" : "只分析已有快照。"}{" "}
        计划不会自动回复或发布。暂停只影响本计划，正在执行的任务和独立日程不变。
      </small></>}
      <div className="cy-line">
        {(!a.editGoal || goal) && <button className="primary" disabled={!goal.trim()} onClick={() => save(true)}>
          {p?.enabled ? "保存复盘设置" : "开启持续复盘"}
        </button>}
        {p?.enabled && <button onClick={() => save(false)}>暂停计划</button>}
      </div>
    </fieldset>
  );
}
export function GoalPlan({
  account: x,
  board,
  actions: a,
  embedded,
}: {
  account: AccountView;
  board?: Board;
  actions: Actions;
  embedded?: boolean;
}) {
  const p = board?.plans.find((p) => p.accountId === x.id),
    reports = board?.reviews.filter((r) => r.accountId === x.id) || [];
  if (x.platform !== "xhs") return null;
  const settings = a.ops === false ? (
    a.install ? <button onClick={a.install}>安装社媒运营空间</button>
      : <small>请先在电脑安装社媒运营空间</small>
  ) : <PlanForm key={x.id + "-" + p?.revision + "-" + x.goal} account={x} p={p} a={a} />;
  return (
    <div className="cycle cy-plan">
      {p && (
        <>
          {!embedded && <strong>{x.goal ?? p.goal}</strong>}
          {(!embedded || x.goal === p.goal) && <small>
            {x.goal != null && x.goal !== p.goal ? "账号目标已更新，请重新确认复盘设置" : p.enabled
              ? "跟踪" +
                labels[p.focus] +
                (p.target ? " · 达到 " + p.target + " 后暂停" : "") +
                " · 下次 " +
                stamp(p.nextAt) +
                " · " +
                (p.collect ? "允许采集" : "仅已有数据") + (p.research ? " · 主动研究" : "")
              : "已暂停 · " + p.reason}
          </small>}
        </>
      )}
      {reports[0] && <Report r={reports[0]} a={a} />}
      {reports.length > 1 && (
        <details>
          <summary>以往复盘（{reports.length - 1}）</summary>
          {reports.slice(1).map((r) => (
            <Report key={r.id} r={r} a={a} />
          ))}
        </details>
      )}
      {embedded ? settings : <details>
        <summary>{a.editGoal ? "运营复盘设置" : p ? "调整目标、授权或暂停" : "设置目标与持续复盘"}</summary>
        {settings}
      </details>}
    </div>
  );
}
export function Follow({ data: d, actions: a, goalsOnly }: { data: TodayView; actions: Actions; goalsOnly?:boolean }) {
  const [selected, set] = useState("");
  const board = d.cycle;
  if (!board) return goalsOnly ? <p>暂无复盘数据。</p> : null;
  const ids = new Set([...d.asks.map((x) => x.id), ...d.drafts.map((x) => x.id)]);
  const rest = board.work.filter((w) => !ids.has(w.id) && !ids.has(w.draftId || ""));
  const active = rest.filter((w) => !["reviewed", "declined", "closed"].includes(w.state));
  const accounts = d.accounts.filter((x) => x.platform === "xhs");
  const x =
    accounts.find((x) => x.id === selected) ||
    accounts.find((x) => x.id === board.reviews[0]?.accountId) ||
    accounts[0];
  const rows = (list: Work[]) =>
    list.map((w) => (
      <details key={w.id}>
        <summary>
          {w.handle} · {phase[w.state]}　{w.title || w.topic}
          {w.snoozeUntil > Date.now()
            ? " · " + stamp(w.snoozeUntil) + " 提醒"
            : w.state === "queued" && w.plannedAt
              ? " · " + stamp(w.plannedAt)
              : ""}
        </summary>
        <CycleCard w={w} actions={a} />
      </details>
    ));
  return (
    <section className="cycle cy-follow">
      {board.reviews[0] && (
        <div className="cy-report">
          <b>最近复盘 · {d.accounts.find((x) => x.id === board.reviews[0].accountId)?.handle}</b>
          <p>{board.reviews[0].strategy}</p>
          <small>
            复盘于 {stamp(board.reviews[0].at)} · 数据读于 {stamp(board.reviews[0].readAt)}
          </small>
        </div>
      )}
      {!goalsOnly && !!active.length && (
        <>
          <h3>持续跟进 · {active.length}</h3>
          {rows(active)}
        </>
      )}
      {goalsOnly && !x && <p>当前无支持持续复盘的账号。</p>}
      {goalsOnly && x && a.ops===false && !board.plans.length && <button onClick={a.install}>安装社媒运营空间</button>}
      {x && (a.ops !== false || board.plans.length > 0) && (
        <details open={goalsOnly}>
          <summary>目标与复盘 · {board.plans.filter((p) => p.enabled).length} 个计划运行中</summary>
          <select aria-label="复盘账号" value={x.id} onChange={(e) => set(e.target.value)}>
            {accounts.map((v) => (
              <option key={v.id} value={v.id}>
                {v.handle}
              </option>
            ))}
          </select>
          <GoalPlan account={x} board={board} actions={a} />
        </details>
      )}
    </section>
  );
}
