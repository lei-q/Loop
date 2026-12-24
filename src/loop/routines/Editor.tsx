import { useState } from "react";
import { createPortal } from "react-dom";
import type { Ctx } from "../LoopApp";
import { TRUST } from "../api";
import { Sheet } from "../ui/Sheet";
import { platformName } from "../ui/Platform";
import {
  active,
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
import { endOfWeek } from "./intent";
import "./routines.css";

function RuleFields({ k, value, set }: { k: Key; value: Rule; set: (v: Rule) => void }) {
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
      {interval ? (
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
      {jitter && (
        <button className="btn sm gh" onClick={() => change(main)}>
          取消浮动 {jitter}
        </button>
      )}
      {k === "browse" && (
        <label>
          每次浏览{" "}
          <input
            type="number"
            aria-label="浏览秒数"
            min="10"
            max="1800"
            value={value.seconds ?? 600}
            onChange={(e) => set({ ...value, seconds: Number(e.target.value) })}
          />{" "}
          秒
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
      {!valid(k, value) && (
        <small className="rt-alert">核对时间（如 09:00,18:00）、条数（1–50）和浏览秒数（10–1800）。</small>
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
      {change.edits.map((e) => {
        const k = keyOf(e.skill);
        const j = r.jobs.find((j) => j.skill === e.skill);
        const topics = e.topics || j?.params?.topics;
        return (
          <div key={e.skill}>
            <span>{titles[k]}</span>
            <span>
              {active(r, k) && <s>{summary(r, k)}</s>} {e.enabled ? describe(k, e) : "停用"}
              {e.enabled && k === "browse" && (topics || (j && hasTopic(j))) && (
                <small> 原有或本号话题 {String(topics ?? "")}</small>
              )}
              {e.enabled && k === "browse" && (j?.params?.like || j?.params?.follow) ? (
                <strong> 保留原点赞或关注设置</strong>
              ) : null}
              {e.enabled && k === "reply" && <small> · {TRUST[j?.trust ?? "confirm"]}</small>}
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
  const saved = preferences().templates;
  const sources = rows.filter((r) => Object.keys(copy(r).rules).length && (!platform || r.platform === platform));
  return (
    <>
      <div className="rt-options">
        {presets
          .filter((t) => !platform || allowed(t, platform))
          .map((t, i) => (
            <button key={t.name} aria-pressed={value?.name === t.name} onClick={() => pick(t)}>
              <b>{t.name}</b>
              <small>
                {platform && platform !== "xhs"
                  ? "每天同步资料"
                  : ["浏览与巡检", "日常与复盘", "优先处理评论", "巡检与数据"][i]}
              </small>
            </button>
          ))}
      </div>
      <div className="rt-line">
        {!!saved.length && (
          <select aria-label="我的模板" value="" onChange={(e) => pick(saved[+e.target.value])}>
            <option value="" disabled>
              我的模板
            </option>
            {saved.map((t, i) => (
              <option key={t.name} value={i} disabled={!!platform && !allowed(t, platform)}>
                {t.name}
              </option>
            ))}
          </select>
        )}
        {!!sources.length && (
          <select aria-label="沿用其他账号" value="" onChange={(e) => pick(copy(sources[+e.target.value]))}>
            <option value="" disabled>
              沿用其他账号
            </option>
            {sources.map((r, i) => (
              <option key={r.id} value={i}>
                {r.handle} · {platformName(r.platform)} · {r.phone}
              </option>
            ))}
          </select>
        )}
      </div>
    </>
  );
}

export function Editor({
  ctx,
  rows: incoming,
  initial,
  close,
  done,
}: {
  ctx: Ctx;
  rows: Row[];
  initial: Draft;
  close: () => void;
  done?: (ids: string[]) => void;
}) {
  const [rows] = useState(incoming);
  const [d, set] = useState(() =>
    initial.template && !initial.patch ? { ...initial, patch: asPatch(initial.template) } : initial,
  );
  const [name, rename] = useState("");
  const [saving, saveAs] = useState(false);
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const [now] = useState(Date.now);
  const [query, search] = useState("");
  const [showSettings, show] = useState(!initial.template && !initial.text);
  const [platform, setPlatform] = useState(d.saveDefault ?? "xhs");
  const selected = rows.filter((r) => d.ids.includes(r.id));
  const targets = selected.filter((r) => !d.template || allowed(d.template, r.platform));
  const base = targets[0] ?? newRow(platform);
  const mode = d.mode ?? "edit";
  const templateOnly = !!d.saveDefault || !!initial.newTemplate;
  const available = keys.filter((k) =>
    templateOnly
      ? capabilities(platform).includes(k)
      : !targets.length || targets.some((r) => capabilities(r.platform).includes(k)),
  );
  const patch = { ...d.perRow?.[base.id], ...d.patch };
  const changes = targets
    .map((r) => compile(r, d, endOfWeek(offset(ctx, r.phone), now)))
    .filter((c) => c.edits.length);
  const excluded = selected.filter((r) => !changes.some((c) => c.before.id === r.id));
  const invalid = changes.some((c) => c.edits.some((e) => e.enabled && !valid(keyOf(e.skill), e)));
  const needsSetup = needsSma(ctx, changes);
  const pick = (t: Template) => {
    set({ ...d, template: t, patch: asPatch(t), perRow: undefined, expand: undefined });
    show(templateOnly);
  };
  const adjust = (k: Key, v: Rule | null | undefined) => set({ ...d, patch: { ...d.patch, [k]: v }, expand: k });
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
      saveAs(false);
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
      ctx.toast("已更新 " + changes.length + " 个账号的日常托管");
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
          ? "本周仅做基础维护"
          : d.title || "调整日常托管";
  const filtered = rows.filter(
    (r) =>
      capabilities(r.platform).length && [r.handle, r.phone, platformName(r.platform)].join(" ").includes(query),
  );
  const node = (
    <Sheet
      icon="◷"
      title={label}
      sub={
        templateOnly
          ? "只保存时间和工作量，不保存授权、人设和话题"
          : "按手机当地时间执行，同一部手机上的工作依次进行"
      }
      width={740}
      onClose={() => !busy && close()}
      closeOnBackdrop={false}
      foot={
        <>
          <span className="nt">
            {templateOnly
              ? "保存在这台电脑上"
              : changes.length + " 个账号 · " + changes.reduce((s, c) => s + c.edits.length, 0) + " 项变化"}
          </span>
          <span className="sp" />
          <button className="btn gh" disabled={busy} onClick={close}>
            取消
          </button>
          <button
            className="btn pri"
            onClick={submit}
            disabled={busy || (templateOnly ? !ready : !changes.length || invalid || needsSetup || bad)}
          >
            {busy ? "保存中…" : templateOnly ? "保存方案" : "确认应用"}
          </button>
        </>
      }
    >
      <fieldset disabled={busy} className="rt rt-editor">
        {d.text && <div className="rt-quote">{d.text}</div>}
        {d.note && <p className="rt-alert">{d.note}</p>}
        {templateOnly ? (
          <div className="rt-line">
            <label>
              适用平台{" "}
              <select
                value={platform}
                onChange={(e) => {
                  setPlatform(e.target.value);
                  set({ ...d, template: undefined, patch: {} });
                }}
              >
                {["xhs", "douyin", "weibo", "bilibili", "kuaishou"].map((id) => (
                  <option key={id} value={id}>
                    {platformName(id)}
                  </option>
                ))}
              </select>
            </label>
            {!d.saveDefault && (
              <input
                aria-label="模板名"
                placeholder="模板名"
                maxLength={32}
                value={name}
                onChange={(e) => rename(e.target.value)}
              />
            )}
          </div>
        ) : (
          <details open={!initial.ids.length || undefined}>
            <summary>
              应用账号 · {selected.length}　
              {selected
                .slice(0, 3)
                .map((r) => r.handle)
                .join("、")}
              {selected.length > 3 ? "…" : ""}
            </summary>
            <div className="rt-line">
              <input
                type="search"
                placeholder="搜索账号、平台或手机"
                value={query}
                onChange={(e) => search(e.target.value)}
              />
              <button className="btn sm" onClick={() => set({ ...d, ids: filtered.map((r) => r.id) })}>
                选中筛选结果
              </button>
            </div>
            <div className="rt-targets">
              {filtered.map((r) => (
                <label key={r.id}>
                  <input
                    type="checkbox"
                    checked={d.ids.includes(r.id)}
                    onChange={(e) =>
                      set({ ...d, ids: e.target.checked ? [...d.ids, r.id] : d.ids.filter((id) => id !== r.id) })
                    }
                  />
                  {r.handle}
                  <small>
                    {platformName(r.platform)} · {r.phone}
                  </small>
                </label>
              ))}
            </div>
          </details>
        )}
        {mode === "edit" && (
          <TemplatePicker
            rows={rows}
            pick={pick}
            value={d.template}
            platform={
              templateOnly
                ? platform
                : selected.length && selected.every((r) => r.platform === selected[0].platform)
                  ? selected[0].platform
                  : undefined
            }
          />
        )}
        {!templateOnly && mode === "edit" && !!changes.length && (
          <div className="rt-preview">
            <b>本次变化 · {changes.length} 个账号</b>
            {changes.slice(0, 2).map((c) => (
              <Diff key={c.before.id} change={c} />
            ))}
            {changes.length > 2 && (
              <details>
                <summary>查看其余 {changes.length - 2} 个账号</summary>
                {changes.slice(2).map((c) => (
                  <Diff key={c.before.id} change={c} />
                ))}
              </details>
            )}
          </div>
        )}
        {mode === "edit" && (
          <>
            <div className="rt-line">
              <b>{d.template ? "沿用「" + d.template.name + "」" : "自定义安排"}</b>
              {d.template && (
                <button
                  className="btn gh sm"
                  onClick={() => set({ ...d, template: undefined, patch: {}, perRow: undefined })}
                >
                  清空选择
                </button>
              )}
              <small>{d.template ? "方案外的日常将停用，保留历史记录。" : "只修改选中的项目。"}</small>
            </div>
            <details className="rt-settings" open={showSettings} onToggle={(e) => show(e.currentTarget.open)}>
              <summary>调整工作与频率</summary>
              {available.map((k) => {
                const v = patch[k],
                  fallback = current(base, k) ?? defaults[k];
                const original = targets.length === 1 && current(base, k);
                return (
                  <section key={k} className="rt-rule">
                    <div className="rt-line">
                      <b>{titles[k]}</b>
                      <select
                        aria-label={titles[k] + "安排"}
                        value={v === null ? "off" : v ? "on" : templateOnly ? "off" : "keep"}
                        onChange={(e) =>
                          adjust(
                            k,
                            e.target.value === "off" ? null : e.target.value === "on" ? fallback : undefined,
                          )
                        }
                      >
                        {!templateOnly && <option value="keep">保持原状</option>}
                        <option value="on">开启</option>
                        <option value="off">停用</option>
                      </select>
                      <button className="plain" onClick={() => adjust(k, v || fallback)}>
                        {v ? describe(k, v) : original ? summary(base, k) : "设置频率"}
                      </button>
                    </div>
                    {v && (d.expand === k || templateOnly) && (
                      <RuleFields k={k} value={v} set={(val) => adjust(k, val)} />
                    )}
                    {v && d.expand === k && k === "browse" && (
                      <small>
                        优先保留本号的话题和互动设置。新任务有账号定位时按话题浏览，否则仅刷推荐流，已有关注流程保持原时长。
                      </small>
                    )}
                    {v && d.expand === k && k === "reply" && (
                      <small>新任务逐条审核。已有任务保留该账号的授权与回复规则。</small>
                    )}
                  </section>
                );
              })}
            </details>
            {!templateOnly && targets.length > 0 && (
              <div className="rt-line">
                <button className="btn sm gh" onClick={() => saveAs(!saving)}>
                  保存为模板
                </button>
                {saving && (
                  <>
                    <input
                      aria-label="模板名"
                      value={name}
                      maxLength={32}
                      placeholder="模板名"
                      onChange={(e) => rename(e.target.value)}
                    />
                    <button className="btn sm" onClick={storeTemplate}>
                      保存 {base.handle} 的安排
                    </button>
                  </>
                )}
              </div>
            )}
          </>
        )}
        {!templateOnly && (
          <>
            {mode !== "edit" && <b>本次变化</b>}
            {mode === "week" && (
              <small>暂停浏览和评论，保留原有巡检、数据和复盘。下周一按手机当地时间自动恢复。</small>
            )}
            {mode === "pause" && (
              <small>暂停托管日常与复盘，撤销待执行的自动任务。正在运行、手动安排和发布不受影响。</small>
            )}
            {mode !== "edit" && changes.map((c) => <Diff key={c.before.id} change={c} />)}
            {!!excluded.length && (
              <small>无变化或不支持此项，已跳过 {excluded.map((r) => r.handle).join("、")}</small>
            )}
            {changes.some((c) => c.edits.some((e) => e.enabled && e.schedule.startsWith("every "))) && (
              <small>间隔任务确认后即开始首轮，遵循手机休息时段。</small>
            )}
            {bad && <p className="rt-alert">请先恢复异常账号，或取消选中。</p>}
            {needsSetup && (
              <div className="rt-alert">
                纯浏览环境尚未就绪，Loop 会自动准备。也可以先停用浏览。{" "}
                <button
                  className="btn sm"
                  onClick={() => {
                    close();
                    ctx.openSma();
                  }}
                >
                  查看环境
                </button>
              </div>
            )}
            {invalid && <p className="rt-alert">请核对频率和参数。</p>}
          </>
        )}
        {error && (
          <div role="alert" className="rt-alert">
            {error}　请关闭后重新核对。
          </div>
        )}
      </fieldset>
    </Sheet>
  );
  return createPortal(node, document.querySelector(".loop") ?? document.body);
}

export function useOnboarding(ctx: Ctx, platform: string) {
  const { board } = useBoard(ctx);
  const [chosen, choose] = useState<{ platform: string; t?: Template }>();
  const [custom, edit] = useState(false);
  const supported = ctx.installed.includes("ops") && capabilities(platform).length > 0;
  const t = supported
    ? chosen?.platform === platform
      ? chosen.t
      : (preferences().defaults[platform] ?? presets[3])
    : undefined;
  const pick = (value?: Template) => {
    choose({ platform, t: value });
    edit(false);
  };
  const change = t ? compile(newRow(platform), { ids: [], patch: asPatch(t) }) : null;
  const setup = !!change && needsSma(ctx, [change]);
  const invalid = !!change && (!change.edits.length || change.edits.some((e) => !valid(keyOf(e.skill), e)));
  const node = !supported ? (
    <small>仅接入账号，暂不开启日常托管。</small>
  ) : (
    <div className="rt rt-onboard">
      <b>希望 Loop 平时怎么照顾这个账号？</b>
      <TemplatePicker rows={board?.rows ?? []} pick={pick} value={t} platform={platform} />
      <div className="rt-line">
        <button
          type="button"
          className="btn sm"
          onClick={() => {
            choose({ platform, t: { name: "自定义", rules: { ...t?.rules } } });
            edit(true);
          }}
        >
          自定义
        </button>
        <button className="btn sm gh" type="button" onClick={() => pick()}>
          暂不托管
        </button>
      </div>
      <b>{t?.name ?? "暂不托管"}</b>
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
    </div>
  );
  return { node, blocked: setup || invalid, finish: (id: string) => startNew(ctx, id, t) };
}
