import { useState } from "react";
import { createPortal } from "react-dom";
import type { Ctx } from "../LoopApp";
import { TRUST } from "../api";
import { Sheet } from "../ui/Sheet";
import { platformName } from "../ui/Platform";
import { UserError } from "../ui/developerMode";
import {
  asPatch,
  blocked,
  capabilities,
  compile,
  copy,
  current,
  defaults,
  hasTopic,
  jobs,
  keyOf,
  keys,
  newRow,
  portable,
  presets,
  titles,
  valid,
  type Change,
  type Draft,
  type Key,
  type Row,
  type Rule,
  type Rules,
  type Template,
} from "./model";
import {
  allowed,
  apply,
  catalog,
  describe,
  needsSma,
  offset,
  preferences,
  save,
  startNew,
  useBoard,
} from "./store";
import { endOfWeek, recommend } from "./intent";
import "./routines.css";

type FieldProps = { k: Key; value: Rule; set: (v: Rule) => void };
function Workload({k,value,set}:FieldProps) {
  return <>
      {k === "browse" && (
        <label>
          每次浏览{" "}
          <input
            type="number"
            aria-label="每次浏览分钟数"
            min={1/6}
            max={30}
            step="any"
            value={value.seconds===0?"":+((value.seconds ?? 600)/60).toFixed(2)}
            onChange={(e) => set({ ...value, seconds: Math.round(Number(e.target.value)*60) })}
          />{" "}
          分钟
        </label>
      )}
      {(k === "reply" || k === "stats") && (
        <label>
          每次最多{" "}
          <input
            type="number"
            aria-label="每次条数"
            min="1"
            max="50"
            value={value.count ?? defaults[k].count}
            onChange={(e) => set({ ...value, count: Number(e.target.value) })}
          />
          {k === "stats" ? " 篇" : " 条"}
        </label>
      )}
  </>;
}
function RuleFields({ k, value, set }: FieldProps) {
  const change = (schedule: string) => set({ ...value, schedule });
  const interval = value.schedule.startsWith("every ");
  const [main, jitter] = value.schedule.split(" jitter ");
  const number = parseInt(main.slice(6));
  const unit = main.endsWith("m") ? "m" : "h";
  if (k === "review")
    return (
      <select aria-label="复盘频率" value={value.schedule} onChange={(e) => change(e.target.value)}>
        {[12, 24, 48, 72, 168].map((h) => (
          <option key={h} value={h}>
            {describe("review", { schedule: String(h) })}
          </option>
        ))}
      </select>
    );
  return (
    <div className="rt-fields">
      <select
        aria-label="时间类型"
        value={interval ? "interval" : "fixed"}
        onChange={(e) => change(e.target.value === "fixed" ? "at 09:00" : "every 2h")}
      >
        <option value="fixed">每天定时</option>
        <option value="interval">间隔执行</option>
      </select>
      <div className="rt-clock">{interval ? (
        <>
          <input
            type="number"
            aria-label="间隔数值"
            min={1}
            max={unit === "h" ? 168 : 10080}
            value={number || ""}
            onChange={(e) => change("every " + e.target.value + unit)}
          />
          <select
            aria-label="间隔单位"
            value={unit}
            onChange={(e) => change("every " + (number || 1) + e.target.value)}
          >
            <option value="h">小时</option>
            <option value="m">分钟</option>
          </select>
        </>
      ) : (
        <input
          aria-label="每天执行时间"
          className="rt-times"
          value={main.slice(3)}
          placeholder="09:00,18:00"
          onChange={(e) => change("at " + e.target.value.replace(/，|、/g, ",").replace(/\s/g, ""))}
        />
      )}
      </div>
      {jitter && (
        <button className="btn sm gh" onClick={() => change(main)}>
          取消浮动 {jitter}
        </button>
      )}
      <Workload k={k} value={value} set={set}/>
      {!valid(k, value) && (
        <small className="rt-alert">核对时间（如 09:00,18:00）、条数（1–50）和浏览时长（10 秒至 30 分钟）。</small>
      )}
    </div>
  );
}

export function summary(r: Row, k: Key, includeStatus = true) {
  if (k === "review")
    return r.review
      ? (r.review.hours === 168 && !r.review.sunday
          ? "每 7 天"
          : describe(k, { schedule: String(r.review.hours) })) + (r.review.collect ? " · 含采集" : " · 已有快照")
      : "未安排";
  return (
    jobs(r, k)
      .map((j) => {
        const v = portable(j);

        return (
          (includeStatus && !j.enabled ? "已暂停 · " : "") +
          describe(k, v) +
          (k === "reply" ? " · " + TRUST[j.trust] : "") +
          (hasTopic(j) ? " · " + (j.params?.topics || "原互动设置") : "")
        );
      })
      .join(" / ") || "未安排"
  );
}
function Diff({ change }: { change: Change }) {
  const r = change.before;
  return (
    <section className="rt-diff">
      <b>
        {r.handle} <small>{platformName(r.platform)}</small>
      </b>
      <div className="rt-diff-head"><span>工作</span><span>当前安排</span><span>调整后</span></div>
      {change.edits.map((e) => {
        const k = keyOf(e.skill);
        const j = r.jobs.find((j) => j.skill === e.skill);
        const topics = e.topics || j?.params?.topics;
        return (
          <div key={e.skill}>
            <span>{titles[k]}</span>
            <span>{current(r,k) ? summary(r,k) : "未安排"}</span>
            <span>
              {e.enabled ? describe(k, e) : "停用"}
              {e.enabled && k === "browse" && (topics || (j && hasTopic(j))) && (
                <small className="rt-topic">话题 {String(topics ?? "")}</small>
              )}
              {e.enabled && k === "browse" && (j?.params?.like || j?.params?.follow) ? (
                <strong> 保留原点赞或关注设置</strong>
              ) : null}
              {e.enabled && k === "reply" && <small> · {j?.trust==="auto"?"仅匹配时自动发":TRUST[j?.trust ?? "confirm"]}</small>}
              {e.enabled && k === "review" && (
                <small>{r.review?.collect ? " · 延续现有采集授权" : " · 只分析已有快照"}</small>
              )}
            </span>
          </div>
        );
      })}
      {change.until && <small>将在 {new Date(change.until).toLocaleString()}（电脑时间）自动恢复</small>}
    </section>
  );
}
function TemplatePicker({
  rows,
  pick,
  value,
  platform,
}: {
  rows: Row[];
  pick: (t: Template) => void;
  value?: Template;
  platform?: string;
}) {
  const saved = preferences().templates.filter(t=>!platform || allowed(t,platform));
  const sources = rows.filter(r=>(!platform || r.platform===platform) && Object.keys(copy(r).rules).length);
  const [sourceList, showSources]=useState(false);
  const [query, search]=useState("");
  const option=(t:Template, hint:string, id=t.name)=>
    <button type="button" className="plan-link" key={id} onClick={()=>pick(t)}>
      <span>{t.name}</span><small>{hint}</small><span>{value?.name===t.name?"✓":"›"}</span>
    </button>;
  if(sourceList) return <div className="plan-links">
    <div className="rt-line">
      <button className="btn sm gh" type="button" onClick={()=>showSources(false)}>返回模板</button>
      <input type="search" placeholder="搜索账号" value={query} onChange={e=>search(e.target.value)}/>
    </div>
    {sources.filter(r=>r.handle.includes(query)).map(r=>option(copy(r),platformName(r.platform)+" · "+r.phone,r.id))}
  </div>;
  return <div className="plan-links">
    {presets.map((t,i)=>!platform || allowed(t,platform)
      ? option(t,platform && platform!=="xhs"?"每天同步资料":["浏览与巡检","日常与复盘","优先处理评论","巡检与数据"][i]) : null)}
    {saved.map(t=>option(t,"我的模板"))}
    {!!sources.length && <button type="button" className="plan-link" onClick={()=>showSources(true)}>
      <span>沿用其他账号</span><small>{sources.length} 个可选</small><span>›</span>
    </button>}
  </div>;
}

export function Editor({
  ctx,
  rows: incoming,
  initial,
  close,
  done,
  fixedAccount,
}: {
  ctx: Ctx;
  rows: Row[];
  initial: Draft;
  close: () => void;
  done?: (ids: string[]) => void;
  fixedAccount?: boolean;
}) {
  const [rows] = useState(incoming);
  const [d, set] = useState(() =>
    initial.template && !initial.patch ? { ...initial, patch: asPatch(initial.template) } : initial,
  );
  const [name, rename] = useState("");
  type Step = "accounts"|"templates"|"settings"|"preview"|"save";
  const templateOnly = !!initial.saveDefault || !!initial.newTemplate;
  const [step, go] = useState<Step>(templateOnly ? "settings" : !initial.ids.length ? "accounts" :
    initial.text || initial.template || initial.recommendation || initial.mode ? "preview" : "settings");
  const singleItem = initial.expand && !initial.text && !initial.perRow ? initial.expand : undefined;
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const [now] = useState(Date.now);
  const [query, search] = useState("");
  const [platform, setPlatform] = useState(d.saveDefault ?? "xhs");
  const selected = rows.filter((r) => d.ids.includes(r.id));
  const targets = selected.filter((r) => !d.template || allowed(d.template, r.platform));
  const base = targets[0] ?? newRow(platform);
  const mode = d.mode ?? "edit";
  const available = singleItem ? [singleItem] : keys.filter((k) =>
    templateOnly
      ? capabilities(platform).includes(k)
      : !targets.length || targets.some((r) => capabilities(r.platform).includes(k)),
  );
  const patch = { ...d.perRow?.[base.id], ...d.patch };
  const changes = targets
    .map((r) => compile(r, d, d.sevenDays ? now + 7*86400000 : endOfWeek(offset(ctx, r.phone), now)))
    .filter((c) => c.edits.length);
  const excluded = selected.filter((r) => !changes.some((c) => c.before.id === r.id));
  const invalid = changes.some((c) => c.edits.some((e) => e.enabled && !valid(keyOf(e.skill), e)));
  const needsSetup = needsSma(ctx, changes);
  const pick = (t: Template) => {
    set({ ...d, template: t, patch: asPatch(t), recommendation:false, perRow: undefined, expand: undefined });
    go("settings");
  };
  const adjust = (k: Key, v: Rule | null | undefined) => set({ ...d, recommendation:false, patch: { ...d.patch, [k]: v }, expand: k });
  const rules: Rules = templateOnly ? {} : copy(base).rules;
  for (const k of available) {
    const v = patch[k];
    if (!capabilities(base.platform).includes(k)) continue;
    if (v) rules[k] = v;
    else if (v === null) delete rules[k];
  }
  const ready = Object.entries(rules).length > 0 && Object.entries(rules).every(([k, v]) => valid(k as Key, v));
  const bad = changes.some((c) => blocked(c.before) && c.edits.some((e) => e.enabled));
  function storeTemplate() {
    const prefs = preferences(),
      label = name.trim();
    if (!ready) return fail("请至少开启一项日常，并核对频率。");
    if (d.saveDefault) {
      prefs.defaults[platform] = { name: d.template?.name ?? "自定义", rules };
    } else {
      if (!label || catalog().some((t) => t.name === label)) return fail("请填写未使用的模板名");
      prefs.templates.push({ name: label, rules });
    }
    save(prefs);
    ctx.toast(d.saveDefault ? "以后接入时将预选此方案，确认后生效" : "已保存为本机模板");
    if (templateOnly) {
      done?.([]);
      close();
    } else {
      go("settings");
      fail("");
    }
  }
  async function submit() {
    if (busy) return;
    if (templateOnly) return storeTemplate();
    wait(true);
    fail("");
    try {
      await apply(changes);
      ctx.toast("已更新 " + changes.length + " 个账号的运营方案");
      ctx.refresh();
      done?.(changes.map((c) => c.before.id));
      close();
    } catch (e) {
      fail(String(e));
      ctx.refresh();
      wait(false);
    }
  }
  const label =
    mode === "pause"
      ? "暂停托管"
      : mode === "resume"
        ? "恢复托管"
        : mode === "week"
          ? d.sevenDays ? "暂停互动 7 天" : "本周仅做基础维护"
          : d.title || "调整运营方案";
  const filtered = rows.filter(
    (r) =>
      capabilities(r.platform).length && [r.handle, r.phone, platformName(r.platform)].join(" ").includes(query),
  );
  const context = selected.length===1 ? selected[0].handle+" · "+platformName(selected[0].platform) : selected.length+" 个账号";
  const labels = {accounts:"选择账号",templates:"选择方案",settings:templateOnly || singleItem?label:"调整运营方案",preview:label,save:"保存为模板"};
  const back=()=>go(step==="templates" || step==="save" ? "settings" : "preview");
  const afterScope = mode!=="edit" || d.template || d.text || d.recommendation ? "preview" : "settings";
  const node = (
    <Sheet icon="◷" title={labels[step]}
      sub={templateOnly?"只保存时间和工作量，不复制授权、人设或话题":step==="accounts"?"仅对选中的账号生效":context+" · 按手机当地时间执行"}
      width={step==="save" || d.workloadOnly && step==="settings"?460:690} onClose={()=>!busy&&close()} closeOnBackdrop={false}
      foot={<>
        {step==="preview" && mode==="edit" && <button className="btn gh" disabled={busy} onClick={()=>go("settings")}>调整安排</button>}
        {step==="settings" && !templateOnly && !singleItem && targets.length>0 && <button className="btn gh" disabled={!ready} onClick={()=>go("save")}>保存为模板</button>}
        <span className="sp"/>
        {step==="templates" || step==="save" ? <button className="btn gh" onClick={back}>返回</button>:
          <button className="btn gh" disabled={busy} onClick={close}>取消</button>}
        {step==="accounts" && <button className="btn pri" disabled={!selected.length} onClick={()=>go(afterScope)}>下一步</button>}
        {step==="settings" && !templateOnly && <button className="btn pri" disabled={!changes.length||invalid} onClick={()=>go("preview")}>核对变化</button>}
        {step==="save" && <button className="btn pri" disabled={!name.trim()} onClick={storeTemplate}>保存 {base.handle} 的安排</button>}
        {(step==="preview" || step==="settings" && templateOnly) &&
          <button className="btn pri" onClick={submit} disabled={busy || (templateOnly ? !ready : !changes.length || invalid || needsSetup || bad)}>
            {busy?"保存中…":templateOnly?"保存方案":"确认应用"}
          </button>}
      </>}>
      <fieldset key={step} disabled={busy} className="rt rt-editor">
        {step==="accounts" && <>
          <div className="rt-line">
            <input type="search" placeholder="搜索账号、平台或手机" value={query} onChange={e=>search(e.target.value)}/>
            <button className="btn sm" onClick={()=>set({...d,ids:filtered.map(r=>r.id)})}>选中筛选结果</button>
            <span className="sp"/><small>已选 {selected.length} 个账号</small>
          </div>
          <div className="rt-selection">{filtered.map(r=>
            <label key={r.id}>
              <input type="checkbox" checked={d.ids.includes(r.id)} onChange={e=>set({...d,ids:e.target.checked?[...d.ids,r.id]:d.ids.filter(id=>id!==r.id)})}/>
              <span>{r.handle}</span><small>{platformName(r.platform)}</small><small>{ctx.phones.find(p=>p.id===r.phone)?.name??r.phone}</small>
            </label>)}</div>
        </>}
        {step==="templates" && <TemplatePicker rows={fixedAccount?rows.filter(r=>r.id!==base.id):rows} pick={pick} value={d.template}
          platform={templateOnly?platform:selected.length&&selected.every(r=>r.platform===selected[0].platform)?selected[0].platform:undefined}/>}
        {step==="save" && <label>模板名<input aria-label="模板名" value={name} maxLength={32} onChange={e=>rename(e.target.value)}/></label>}
        {step==="settings" && <>
          {templateOnly && d.text && <div className="rt-quote">{d.text}</div>}
          {templateOnly && <div className="rt-line"><label>适用平台
            <select value={platform} onChange={e=>{setPlatform(e.target.value);set({...d,template:undefined,patch:{}})}}>
              {["xhs","douyin","weibo","bilibili","kuaishou"].map(id=><option key={id} value={id}>{platformName(id)}</option>)}
            </select></label>
            {!d.saveDefault && <input aria-label="模板名" placeholder="模板名" maxLength={32} value={name} onChange={e=>rename(e.target.value)}/>}
          </div>}
          {!singleItem && <div className="plan-links">
            {!templateOnly && !fixedAccount && <button className="plan-link" onClick={()=>go("accounts")}><span>应用账号</span><small>{context}</small><span>›</span></button>}
            <button className="plan-link" onClick={()=>go("templates")}><span>选择模板</span><small>{d.template?.name??"自定义安排"}</small><span>›</span></button>
          </div>}
          {d.template && <small>方案外的日常将停用，保留历史记录。<button className="plain" onClick={()=>set({...d,template:undefined,patch:{},perRow:undefined})}>清空选择</button></small>}
          <div className="rt-settings">
            {available.map(k=>{
              const multi=targets.length>1 && targets.some(r=>d.perRow?.[r.id]?.[k]!==undefined) && !Object.prototype.hasOwnProperty.call(d.patch??{},k);
              const v=multi?undefined:patch[k];
              const original=targets.length===1 && current(base,k);
              if (d.workloadOnly && v) return <div key={k} className="rt-line">
                <span>{titles[k]}</span><span className="sp"/>
                <Workload k={k} value={v} set={value=>adjust(k,value)}/>
              </div>;
              return <div key={k} className="rt-line rt-config">
                <span>{titles[k]}</span>
                <select aria-label={titles[k]+"安排"} value={v===null?"off":v?"on":templateOnly?"off":"keep"}
                  onChange={e=>adjust(k,e.target.value==="off"?null:e.target.value==="on"?original||defaults[k]:undefined)}>
                  {!templateOnly && <option value="keep">{multi?"分别安排":"保持原状"}</option>}
                  <option value="on">开启</option><option value="off">停用</option>
                </select>
                {v ? <RuleFields k={k} value={v} set={value=>adjust(k,value)}/> :
                 <small>{multi?"按各账号的调整执行":v===null?"停用此项":original?summary(base,k):targets.length>1?"不改变已有安排":"尚未安排"}</small>}
              </div>
            })}
          </div>
          {!d.workloadOnly && patch.reply && <small>新任务逐条审核，已有任务保留该账号的授权与回复规则。</small>}
          {!d.workloadOnly && patch.browse && <small>优先使用本号话题和互动设置。已有关注流程保持原时长。</small>}
        </>}
        {step==="preview" && <>
          {d.text && <div className="rt-quote">{d.text}</div>}
          {mode==="week" && <small>暂停浏览和评论，保留巡检、数据和复盘。{d.sevenDays?"7 天后自动恢复。":"下周一按手机当地时间自动恢复。"}</small>}
          {mode==="pause" && <small>暂停日常和复盘，撤销待执行的自动任务。正在运行的工作、手动安排和发布不受影响。</small>}
          {d.note && <p className="rt-alert">{d.note}</p>}
          {d.recommendation && targets.length===1 && !changes.length && <p>{recommend(base,d.text).reason}</p>}
          {changes.map(c=><div key={c.before.id} className="rt-preview">
            {d.recommendation && <span>{recommend(c.before,d.text).reason}</span>}
            <Diff change={c}/>
          </div>)}
          {!!excluded.length && <small>无变化或不支持此项，已跳过 {excluded.map(r=>r.handle).join("、")}</small>}
          {changes.some(c=>c.edits.some(e=>e.enabled && e.schedule.startsWith("every "))) && <small>间隔任务确认后开始首轮，遵循手机休息时段。</small>}
          {bad && <p className="rt-alert">请先恢复异常账号，或取消选中。</p>}
          {needsSetup && <div className="rt-alert">纯浏览环境尚未就绪，Loop 会自动准备。也可以先停用浏览。
            <button className="btn sm" onClick={()=>{close();ctx.openSma()}}>查看环境</button>
          </div>}
        </>}
        {invalid && <p className="rt-alert">请核对频率和参数。</p>}
        {error && <div role="alert" className="rt-alert"><UserError error={error} /></div>}
      </fieldset>
    </Sheet>
  );
  return createPortal(node, document.querySelector(".loop") ?? document.body);
}

export function useOnboarding(ctx: Ctx, platform: string) {
  const { board } = useBoard(ctx);
  const [chosen, choose] = useState<{ platform: string; t?: Template }>();
  const [custom, edit] = useState(false);
  const [choosing, chooseMode] = useState(false);
  const supported = ctx.installed.includes("ops") && capabilities(platform).length > 0;
  const t = supported
    ? chosen?.platform === platform
      ? chosen.t
      : (preferences().defaults[platform] ?? presets[2])
    : undefined;
  const pick = (value?: Template) => {
    choose({ platform, t: value });
    edit(false);chooseMode(false);
  };
  const change = t ? compile(newRow(platform), { ids: [], patch: asPatch(t) }) : null;
  const setup = !!change && needsSma(ctx, [change]);
  const invalid = !!change && (!change.edits.length || change.edits.some((e) => !valid(keyOf(e.skill), e)));
  const node = !supported ? (
    <small>仅接入账号，暂不自动执行。</small>
  ) : (
    <div className="rt rt-onboard">
      <div className="rt-onboard-intro">
        <b>Loop 会按下面的安排帮这个账号做日常。</b>
        <small>每项工作都会显示执行时间和确认方式。登录、验证码和需要你判断的事情会停下来等你。</small>
      </div>
      <button type="button" className="plan-link" onClick={()=>chooseMode(!choosing)}><span>当前安排</span><small>{choosing?"返回":t?.name??"暂不自动执行"}</small><span>›</span></button>
      {choosing ? <>
      <TemplatePicker rows={board?.rows ?? []} pick={pick} value={t} platform={platform} />
      <div className="rt-line">
        <button
          type="button"
          className="btn sm"
          onClick={() => {
            choose({ platform, t: { name: "自定义", rules: { ...t?.rules } } });
            edit(true);chooseMode(false);
          }}
        >
          自定义
        </button>
        <button className="btn sm gh" type="button" onClick={() => pick()}>
          暂不自动执行
        </button>
      </div>
      </> : <>
      {custom &&
        t &&
        capabilities(platform).map((k) => {
          const v = t.rules[k];
          const set = (rule?: Rule) =>
            choose({ platform, t: { name: "自定义", rules: { ...t.rules, [k]: rule } } });
          return (
            <div key={k}>
              <label>
                <input
                  type="checkbox"
                  checked={!!v}
                  onChange={(e) => set(e.target.checked ? defaults[k] : undefined)}
                />
                {titles[k]}
              </label>
              {v && <RuleFields k={k} value={v} set={set} />}
            </div>
          );
        })}
      {!custom &&
        change?.edits.map((e) => (
          <small key={e.skill}>
            {titles[keyOf(e.skill)]} · {describe(keyOf(e.skill), e)}
          </small>
        ))}
      {t?.rules.reply && <small>回复逐条交给你确认，新账号独立使用自己的人设。</small>}
      {t?.rules.review && <small>只复盘已有数据。</small>}
      {setup && <small className="rt-alert">正在等待纯浏览环境就绪，可选仅做监测或暂不托管。</small>}
      {invalid && <small className="rt-alert">请选一项可用的日常并核对参数。</small>}
      </>}
    </div>
  );
  return { node, blocked: (supported && choosing) || setup || invalid, finish: (id: string) => startNew(ctx, id, t) };
}
