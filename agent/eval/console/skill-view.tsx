import { useState, useEffect } from "react";
import { Reader, SkillLinks, Attachment, SkillTree, Browser, includesRow, category, labels } from "./skill-reader";
import { diffLines } from "diff";

import type { Detail, Row, Preview } from "./skill-library";
import type { Revision } from "./domain";
import type { Files, info } from "./skill-files";

export type SkillFocus = { id: string; context?: string; origin: string };
type Turn = { question: string; analysis: string; body: string };
type Thread = { draft: string; turns: Turn[]; opened: boolean; source: string };
type Props = {
  focus?: SkillFocus;
  back: () => void;
  dirty: { current: boolean };
  demo: boolean;
  open: () => void;
  count: (n: number) => void;
  track: (id: string, run?: string) => void;
  legacy: Revision[];
};
const main = "SKILL.md",
  short = (v?: string) => v?.slice(0, 10) || "—";
const time = (n?: number) => (n ? new Date(n).toLocaleString("zh-CN", { hour12: false }) : "尚未检查");
const status = (r: Row) =>
  r.deleted
    ? "已删除"
    : r.archived
      ? "已归档"
      : r.disabled
        ? "本机停用"
        : r.error
          ? "检查失败"
          : r.pending
            ? "有新版"
            : r.draft
              ? "候选"
              : r.ignored
                ? "已忽略"
                : r.watch
                  ? "监控中"
                  : r.source
                    ? "已暂停"
                    : "本地技能";
const tone = (r: Row) => (r.error ? "sk-fail" : r.pending ? "sk-warn" : r.draft || r.watch ? "sk-ok" : "");
const topics = ["全部", "上游更新", "候选", "本地技能", "已停用", "已归档", "已删除"];
const confirmAI = () =>
  confirm(
    "将所填需求或该技能的原版、仓库版、新版和已保存候选的主文档交给 Codex CLI 分析。请确认内容可发送且不含私人信息。",
  );
async function call(op: string, params: object = {}) {
  const r = await fetch("/api", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ space: "local", skills: { op, ...params } }),
  });
  const data = await r.json();
  if (!r.ok) throw Error(data.error || "读取失败");
  return data;
}
type Run = (work: () => Promise<void>, note?: string) => void;
function Checks({ meta }: { meta: ReturnType<typeof info> }) {
  return (
    <div className="sk-check">
      <p>
        {meta.version && "声明版本 " + meta.version + "　"}工具 {meta.tools.join("、") || "未声明"}　依赖{" "}
        {meta.requires.join("、") || "未声明"}　插件 {meta.plugins.join("、") || "未声明"}
      </p>
      {meta.warnings.map((w) => (
        <p className="sk-warn" key={w}>
          {w}
        </p>
      ))}
      {meta.errors.map((w) => (
        <p className="sk-fail" key={w}>
          {w}
        </p>
      ))}
    </div>
  );
}
function Importer({
  link,
  groups,
  run,
  close,
  done,
}: {
  link?: Detail;
  groups: string[];
  run: Run;
  close: () => void;
  done: (d: Detail) => Promise<void>;
}) {
  const [mode, choose] = useState(0),
    [url, address] = useState(link?.base?.source?.url || ""),
    [raw, type] = useState(""),
    [choices, pick] = useState<string[]>([]);
  const [sha, original] = useState("");
  const [author, credit] = useState(""),
    [watch, enable] = useState(true),
    [preview, show] = useState<Preview>(),
    [group, sort] = useState("general"),
    [slug, name] = useState("");
  function read(input: object) {
    run(async () => {
      const p = await call("preview", input);
      if (p.choices) {
        pick(p.choices);
        return;
      }
      show(p);
      credit(p.snap.author);
      sort(p.recommendation.group);
      name(p.recommendation.slug);
    });
  }
  async function upload(list: File[]) {
    const files: Files = {},
      excluded: string[] = [];
    for (const f of list) {
      const path = f.webkitRelativePath
        ? f.webkitRelativePath.split("/").slice(1).join("/")
        : list.length === 1
          ? main
          : f.name;
      if (
        (!/\.(md|txt)$/i.test(f.name) && !/^(LICENSE|NOTICE|COPYING)$/i.test(f.name)) ||
        path.split("/").some((s) => s.startsWith("."))
      ) {
        excluded.push(path);
        continue;
      }
      if (f.size > 500000 || Object.keys(files).length >= 100) throw Error("请选择较小的技能文件夹");
      files[path] = await f.text();
    }
    const p = await call("preview", { files, excluded });
    show(p);
    credit(p.snap.author);
    sort(p.recommendation.group);
    name(p.recommendation.slug);
  }
  const p = preview?.snap;
  return (
    <div className="sk-card">
      <div className="sk-bar">
        <h2>{link ? "关联来源 · " + link.key : "录入内置技能"}</h2>
        <button onClick={close}>返回列表</button>
      </div>
      {link ? (
        <p>
          以本次读取的版本作为跟踪起点，保留 LOOP 正文。若已关联，将替换原跟踪起点。关联后可点「检查此项」读取当前版本。
        </p>
      ) : (
        <div className="filters">
          {["GitHub / 网页", "本机文件", "粘贴原文", "请 Codex 编写"].map((v, i) => (
            <button
              key={v}
              aria-pressed={mode === i}
              onClick={() => {
                choose(i);
                show(undefined);
                pick([]);
                type("");
              }}
            >
              {v}
            </button>
          ))}
        </div>
      )}
      {!preview || !p ? (
        <>
          {mode === 0 ? (
            <>
              <label>
                公开仓库、技能目录或网页地址
                <input
                  placeholder="https://github.com/作者/仓库"
                  value={url}
                  onChange={(e) => {
                    address(e.target.value);
                    original("");
                    pick([]);
                  }}
                />
              </label>
              {link && /github\.com|githubusercontent\.com/i.test(url) && (
                <label>
                  最初借鉴的 Git 提交（可选）
                  <input
                    placeholder="40 位 SHA，留空从当前版本跟踪"
                    value={sha}
                    onChange={(e) => {
                      original(e.target.value);
                      pick([]);
                    }}
                  />
                </label>
              )}
              <div className="sk-actions">
                <button className="primary" disabled={!url.trim()} onClick={() => read({ url, sha })}>
                  读取来源
                </button>
                <small>仅获取公开文档，不运行第三方代码。动态网页可改用粘贴原文。</small>
              </div>
              {choices.length > 0 && (
                <>
                  <h3>选择一个技能目录</h3>
                  <div className="sk-choices">
                    {choices.map((path) => (
                      <button key={path} onClick={() => read({ url, path, sha })}>
                        {path}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </>
          ) : mode === 1 ? (
            <>
              <p>选择 SKILL.md 或包含它的文件夹。仅导入 Markdown、文本和许可文件。</p>
              {[false, true].map((folder) => (
                <label key={String(folder)}>
                  {folder ? "技能文件夹" : "技能文件"}
                  <input
                    type="file"
                    accept={folder ? undefined : ".md"}
                    {...(folder ? { webkitdirectory: "" } : {})}
                    onChange={(e) => {
                      const list = Array.from(e.target.files ?? []);
                      e.target.value = "";
                      if (list.length) run(() => upload(list));
                    }}
                  />
                </label>
              ))}
            </>
          ) : (
            <>
              <label>
                {mode === 2 ? "SKILL.md 原文" : "说明任务、适用条件、限制和成功标准"}
                <textarea
                  rows={10}
                  placeholder={
                    mode === 2
                      ? "---\nname: 技能名称\ndescription: 何时使用\n---\n\n操作步骤"
                      : "例：根据每周笔记表现建议下周选题，发布前由我确认。"
                  }
                  value={raw}
                  onChange={(e) => type(e.target.value)}
                />
              </label>
              <button
                className="primary"
                disabled={!raw.trim()}
                onClick={() => {
                  if (mode === 2) read({ files: { [main]: raw } });
                  else if (confirmAI()) read({ prompt: raw, approved: true });
                }}
              >
                {mode === 2 ? "预览技能" : "生成草稿"}
              </button>
            </>
          )}
        </>
      ) : (
        <>
          <h3>
            {preview.meta.name || "待填写名称"} · {Object.keys(p.files).length} 份文档
          </h3>
          <p>{preview.meta.description}</p>
          <Checks meta={preview.meta} />
          {!link && (
            <div className="sk-review">
              <b>
                推荐 {labels[preview.recommendation.group]} · {preview.recommendation.reason}
              </b>
              <p>
                新建位置 · skills/{group}/{slug}/SKILL.md　可在下方调整
              </p>
              {!preview.recommendation.matches.length && <small>未发现同名或明显相似的内置技能</small>}
              {preview.recommendation.matches.map((m) => (
                <div className="sk-bar" key={m.key}>
                  <span>
                    {m.name} · {m.key} · {m.why} {m.blocked}
                  </span>
                  {!m.blocked && (
                    <button
                      onClick={() => {
                        if (
                          confirm(
                            "合并至 " +
                              m.key +
                              " 的候选？保留原配置和来源，仅追加正文和无冲突的附件。请在差异中核对权限和许可。",
                          )
                        )
                          run(
                            async () =>
                              done(
                                await call("integrate", {
                                  key: m.key,
                                  token: m.token,
                                  current: m.current,
                                  ticket: preview.ticket,
                                  approved: true,
                                }),
                              ),
                            "已合并为候选，请核对差异",
                          );
                      }}
                    >
                      合并到此技能
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
          {preview.analysis && <p>{preview.analysis}</p>}
          <div className="sk-cols">
            {!link && (
              <>
                <label>
                  分类
                  <select aria-label="分类" value={group} onChange={(e) => sort(e.target.value)}>
                    {groups.map((g) => (
                      <option value={g} key={g}>
                        {labels[g]} · {g}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  目录标识
                  <input value={slug} onChange={(e) => name(e.target.value)} />
                </label>
              </>
            )}
            <label>
              作者或仓库所有者
              <input value={author} onChange={(e) => credit(e.target.value)} />
            </label>
          </div>
          {p.source && (
            <label className="sk-agree">
              <input type="checkbox" checked={watch} onChange={(e) => enable(e.target.checked)} />
              每天检查此来源 · {p.source.path} {short(p.sha || p.digest)}
            </label>
          )}
          {p.source && /\/(tree|blob)\/[a-f0-9]{40}\//i.test(p.source.url) && (
            <p className="sk-warn">链接固定在一次提交上。需要跟踪新版本时，请使用仓库或分支链接。</p>
          )}
          <p>许可 · {p.license.slice(0, 100) || "未识别，请核实是否可分发"}</p>
          {p.excluded.length > 0 && (
            <details>
              <summary>未导入 {p.excluded.length} 项，可能需要额外依赖</summary>
              <pre>{p.excluded.join("\n")}</pre>
            </details>
          )}
          <pre>{p.files[main]}</pre>
          <div className="sk-actions">
            <button onClick={() => show(undefined)}>重新选择</button>
            <button
              className="primary"
              onClick={() =>
                run(
                  async () => {
                    await done(
                      await call(link ? "link" : "add", {
                        key: link?.key || group + "/" + slug,
                        token: link?.token,
                        current: link?.b.revision,
                        ticket: preview.ticket,
                        enabled: watch,
                        author,
                      }),
                    );
                  },
                  link ? "已关联，仓库正文保持不变" : "已保存为候选，可继续编辑和试用",
                )
              }
            >
              {link ? "确认关联" : "保存为候选"}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

export function Skills({ dirty, demo, open, count, track, legacy, focus, back }: Props) {
  const [file, pickFile] = useState(main);
  const [threads, update] = useState<Record<string, Thread>>({});
  function pick(path: string) {
    const pane = document.querySelector(".sk-grid");
    if (pane && pane.getBoundingClientRect().top < 0) pane.scrollIntoView({ block: "start" });
    pickFile(path);
    sessionStorage.setItem("lib.file", path);
  }
  const [rows, list] = useState<Row[]>([]),
    [groups, group] = useState<string[]>([]),
    [d, detail] = useState<Detail>(),
    [mode, view] = useState("list");
  const [query, search] = useState(""),
    [topic, filter] = useState(location.hash === "#updates" ? 1 : 0);
  const [error, fail] = useState(""),
    [busy, wait] = useState(false),
    [note, notify] = useState("");
  const [editing, mark] = useState(false),
    [sequence, reset] = useState(0);
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (dirty.current) {
        e.preventDefault();
        e.returnValue = true;
      }
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);
  const leave = () => !dirty.current || confirm("编辑内容尚未保存，放弃这些改动？");
  const run: Run = async (work, note = "") => {
    wait(true);
    fail("");
    notify("");
    try {
      await work();
      notify(note);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  };
  function apply(data: { rows: Row[]; groups: string[] }) {
    list(data.rows);
    group(data.groups);
    count(data.rows.filter((r) => r.watch && (r.pending || r.error)).length);
  }
  function select(value?: Detail, path?: string) {
    const selected = path ?? (value?.key === d?.key ? file : main);
    if (!d || d.key !== value?.key || path || !value?.row.documents.includes(selected))
      pick(value?.row.documents.includes(selected) || value?.b.excluded.includes(selected) ? selected : main);
    dirty.current = false;
    mark(false);
    reset((n) => n + 1);
    detail(value);
    view("list");
    if (value) sessionStorage.setItem("lib.key", value.key);
  }
  async function done(value: Detail & { removed?: boolean }) {
    const data = await call("list");
    apply(data);
    if (!value.removed && (!matches(topic, value.row) || !includesRow(value.row, query))) {
      filter(value.row.deleted ? 6 : value.row.archived ? 5 : 0);
      search("");
      history.replaceState(null, "", "#skills");
    }
    select(value.removed ? undefined : value);
  }
  async function refresh(all = false) {
    const data = await call(all ? "checkAll" : "list");
    apply(data);
    const prev = d?.key || focus?.id || sessionStorage.getItem("lib.key");
    if (!d && focus?.id && !data.rows.some((r: Row) => r.id === prev || r.key === prev)) {
      fail("没有找到对应的内置技能 " + prev + "，可能属于个人安装或旧版记录。请从目录选择。");
      return;
    }
    const row =
      data.rows.find(
        (r: Row) => (r.key === prev || r.id === prev) && (!topic || topic !== 1 || r.pending || r.error),
      ) ||
      data.rows.find((r: Row) => r.pending || r.error) ||
      data.rows[0];
    if (row && !matches(topic, row)) filter(row.deleted ? 6 : row.archived ? 5 : 0);
    select(
      row ? await call("read", { key: row.key }) : undefined,
      !d && row?.key === sessionStorage.getItem("lib.key") ? sessionStorage.getItem("lib.file") || main : undefined,
    );
  }
  useEffect(() => {
    if (!demo) run(() => refresh());
  }, [demo]);
  if (demo)
    return (
      <>
        {focus && <button onClick={back}>← 返回{focus.origin}</button>}
        <Browser open={open} initial={focus?.id} />
      </>
    );
  const matches = (i: number, r: Row) =>
    [
      !r.archived && !r.deleted,
      !r.archived && (r.pending || r.error),
      r.draft,
      !r.archived && !r.deleted && !r.source,
      r.disabled && !r.archived && !r.deleted,
      r.archived,
      r.deleted,
    ][i];
  const visible = rows.filter((r) => matches(topic, r) && includesRow(r, query));
  function narrow(i: number, q: string) {
    if (!leave()) return;
    filter(i);
    search(q);
    history.replaceState(null, "", i === 1 ? "#updates" : "#skills");
    const r = rows.find((x) => matches(i, x) && includesRow(x, q));
    if (!r) select(undefined);
    else if (!q) run(async () => select(await call("read", { key: r.key })));
  }
  return (
    <div className="sk">
      {focus && (
        <div className="sk-bar">
          <button onClick={back}>← 返回{focus.origin}</button>
          <small>{focus.context}</small>
        </div>
      )}
      {(busy || note || error) && (
        <div className={"sk-toast " + (error ? "sk-fail" : "")} role={error ? "alert" : "status"}>
          {busy ? "处理中…" : error || note}
          <button
            onClick={() => {
              fail("");
              notify("");
            }}
            disabled={busy}
          >
            关闭
          </button>
        </div>
      )}
      <fieldset disabled={busy}>
        {mode !== "list" ? (
          <Importer
            link={mode === "link" ? d : undefined}
            groups={groups}
            close={() => {
              view("list");
              fail("");
            }}
            run={run}
            done={async (value) => {
              filter(0);
              search("");
              await done(value);
            }}
          />
        ) : (
          <>
            <p className="subtle">全局基础规则在「提示词」中查看，执行时自动生效。这里的技能按需加载。通用方法可跨任务复用，对话专项用于手机执行、文案和复盘。</p>
            <div className="sk-bar">
              <div className="filters">
                {topics.map((t, i) => (
                  <button key={t} aria-pressed={i === topic} onClick={() => narrow(i, "")}>
                    {t} {rows.filter((r) => matches(i, r)).length}
                  </button>
                ))}
              </div>
              <div className="sk-actions">
                <button
                  onClick={() => {
                    if (leave()) run(() => refresh());
                  }}
                >
                  刷新
                </button>
                <button
                  disabled={!rows.some((r) => r.watch)}
                  onClick={() => {
                    if (leave()) run(() => refresh(true), "已检查启用监控的来源");
                  }}
                >
                  检查更新
                </button>
                <button
                  className="primary"
                  onClick={() => {
                    if (leave()) {
                      dirty.current = false;
                      mark(false);
                      view("add");
                      fail("");
                      notify("");
                    }
                  }}
                >
                  ＋ 录入技能
                </button>
              </div>
            </div>
            <div className="sk-grid">
              <div className="sk-list">
                <input
                  type="search"
                  value={query}
                  placeholder="搜索技能、目录、文件或作者"
                  aria-label="搜索技能"
                  onChange={(e) => search(e.target.value)}
                  disabled={editing}
                />
                <SkillTree
                  rows={visible}
                  query={query}
                  selected={d?.key}
                  file={file}
                  status={status}
                  tone={tone}
                  empty={topic === 1 && !query ? "暂无待处理更新" : "没有匹配的技能"}
                  open={(r, path) => {
                    if (d?.key === r.key) {
                      pick(path);
                      return;
                    }
                    if (leave()) run(async () => select(await call("read", { key: r.key }), path));
                  }}
                />
              </div>
              {d && visible.some((r) => r.key === d.key) ? (
                <Editor
                  key={d.key + d.token + d.b.revision + sequence}
                  {...{ d, run, track, done, legacy, file, pick }}
                  related={
                    <SkillLinks
                      rows={rows}
                      selected={d.key}
                      choose={(r) => {
                        if (leave())
                          run(async () => {
                            const next = await call("read", { key: r.key });
                            if (!matches(topic, r) || !includesRow(r, query)) {
                              search("");
                              filter(r.deleted ? 6 : r.archived ? 5 : 0);
                              history.replaceState(null, "", "#skills");
                            }
                            select(next, main);
                          });
                      }}
                    />
                  }
                  context={focus?.id === d.row.id || focus?.id === d.key ? focus?.context : undefined}
                  thread={threads[d.key + "/" + file]}
                  updateThread={(value) => update((t) => ({ ...t, [d.key + "/" + file]: value }))}
                  dirty={(v) => {
                    dirty.current = v;
                    mark(v);
                  }}
                  link={() => {
                    if (leave()) {
                      dirty.current = false;
                      mark(false);
                      view("link");
                    }
                  }}
                />
              ) : (
                <div className="sk-card">
                  <h2>{topic === 1 ? "上游更新" : "技能管理"}</h2>
                  <p>
                    {visible.length
                      ? "选择左侧技能查看详情。"
                      : topic === 1
                        ? "关联来源后，每天按技能目录检查。这里只显示有变更或检查失败的技能。"
                        : "调整筛选条件，或录入新的技能。"}
                  </p>
                  <button onClick={() => narrow(0, "")}>查看全部</button>
                </div>
              )}
            </div>
          </>
        )}
      </fieldset>
    </div>
  );
}

function Diff({ a, b }: { a: string; b: string }) {
  const changes = diffLines(a, b, { maxEditLength: 1500 });
  return (
    <pre>
      {changes
        ? changes.map((v, i) => (
            <span className={v.added ? "sk-ok" : v.removed ? "sk-fail" : ""} key={i}>
              {v.value
                .split("\n")
                .map((l, j, z) =>
                  j === z.length - 1 && !l ? "" : (v.added ? "+ " : v.removed ? "− " : "  ") + l + "\n",
                )
                .join("")}
            </span>
          ))
        : "差异过大，请按文件对照原文"}
    </pre>
  );
}
function Editor({
  related,
  d,
  file,
  pick,
  context,
  thread,
  updateThread,
  run,
  done,
  track,
  dirty,
  link,
  legacy,
}: {
  related: import("react").ReactNode;
  d: Detail;
  file: string;
  pick: (p: string) => void;
  context?: string;
  thread?: Thread;
  updateThread: (t: Thread) => void;
  run: Run;
  done: (d: Detail) => Promise<void>;
  track: Props["track"];
  dirty: (v: boolean) => void;
  link: () => void;
  legacy: Revision[];
}) {
  const { row, b, draft: x, meta, base, latest, key } = d;
  const target = x?.target || latest,
    initial = x?.files || b.files;
  const [files, edit] = useState(initial),
    [compare, mode] = useState(row.pending ? 1 : 4);
  useEffect(() => {
    mode(row.pending ? 1 : 4);
  }, [file]);
  const [test, record] = useState(""),
    [regression, check] = useState(""),
    [reviewer, who] = useState(localStorage.getItem("reviewer") || ""),
    [pass, approve] = useState(false);
  const changed = JSON.stringify(initial) !== JSON.stringify(files);
  const [impact, inspect] = useState<import("./skill-lifecycle").Impact>(),
    [typed, typeId] = useState("");
  const params = { key, token: d.token, current: b.revision };
  const act = (op: string, more: object = {}, note = "") =>
    run(async () => {
      await done(await call(op, { ...params, ...more }));
    }, note);
  const paths = [
    ...new Set([main, ...[files, base?.files, b.files, target?.files].flatMap((o) => Object.keys(o || {}))]),
  ];
  const set = (body?: string) => {
    const next = { ...files };
    if (body === undefined) delete next[file];
    else next[file] = body;
    edit(next);
    dirty(JSON.stringify(initial) !== JSON.stringify(next));
  };
  const past = legacy.filter((v) => v.id === (b.flat ? key + ".md" : key + "/" + file)),
    old = past.filter((v) => past.some((a) => a.base === v.base && a.before === b.files[file])).at(-1);
  const omit = [...new Set([...(d.omitted || []), ...(target?.excluded || []), ...b.excluded])];
  const saved = initial[file] ?? "";
  function discuss() {
    const selection = window.getSelection();
    const excerpt =
      selection?.anchorNode?.parentElement?.closest(".sr-reading") &&
      selection.focusNode?.parentElement?.closest(".sr-reading")
        ? selection.toString().trim().slice(0, 1600)
        : "";
    change({
      opened: !opened,
      ...(!opened && excerpt && !question.trim() ? { draft: "请看这段内容\n" + excerpt + "\n\n我的问题是 " } : {}),
    });
    if (!opened)
      requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".sr-discuss textarea")?.focus());
  }
  const discussion: Thread = thread ?? { opened: !!context, draft: "", turns: [], source: saved };
  const change = (patch: Partial<Thread>) => updateThread({ ...discussion, ...patch });
  const { draft: question, turns, opened } = discussion;
  const stale = discussion.source !== saved;
  const ai = turns.at(-1);
  const label = b.flat ? key + ".md" : key + "/" + file;
  const hidden = x?.remove || (!x && !row.builtin);
  const blocked = changed || !!meta.errors.length;
  const ready = x?.proof && !blocked;
  const src = base?.source;
  return (
    <div className="sk-card">
      <div className="sk-bar">
        <div>
          <small>
            {category(key)}　/　{key}　·　{row.builtin ? "仓库 " + short(b.revision) : x ? "待新增" : "已移除"}
          </small>
          <h2>
            {row.name} <small className={tone(row)}>{status(row)}</small>
          </h2>
        </div>
        <div className="sk-actions">
          {src && !row.archived && !row.deleted && (
            <>
              <button disabled={changed} onClick={() => act("check")}>
                检查此项
              </button>
              <button disabled={changed} onClick={() => act("watch", { enabled: !d.watch })}>
                {d.watch ? "暂停监控" : "每天监控"}
              </button>
            </>
          )}
          {!row.archived && ((row.builtin && !x) || (!row.builtin && x && !x.target)) && (
            <button onClick={link}>{src ? "更换来源" : "关联来源"}</button>
          )}
        </div>
      </div>
      <p>{row.description}</p>
      {row.builtin && (
        <>
          <div className="sk-actions">
            <b>
              {row.disabled === undefined ? "本机设置无法读取" : row.disabled ? "本机停用" : "本机启用"} · {row.id}
            </b>
            {(!row.archived || row.disabled === false) && (
              <button
                disabled={changed || row.disabled === undefined}
                onClick={() => {
                  if (
                    confirm(
                      (row.disabled ? "启用" : "停用") +
                        "本机技能 " +
                        row.id +
                        "？将修改 LOOP 设置，重新打开客户端后核对。进行中任务不受影响。",
                    )
                  )
                    act(
                      row.disabled ? "enable" : "disable",
                      { approved: true, expected: !row.disabled },
                      "已修改本机开关",
                    );
                }}
              >
                {row.disabled ? "启用本机" : "停用本机"}
              </button>
            )}
            <button
              disabled={changed || !!x || row.disabled === undefined}
              onClick={() => {
                if (
                  confirm(
                    row.archived
                      ? "恢复到归档前的本机开关和监控状态？"
                      : "移出常用目录，停用本机并暂停上游监控？仓库文档保留。",
                  )
                )
                  act(row.archived ? "restore" : "archive", { approved: true, expected: !row.disabled });
              }}
            >
              {row.archived ? "恢复归档" : "归档"}
            </button>
            <button disabled={changed} onClick={() => run(async () => inspect(await call("impact", params)))}>
              检查依赖与删除
            </button>
          </div>
          {row.archived && row.disabled === false && <p className="sk-warn">客户端已重新启用，请核对本机开关。</p>}
          {impact && (
            <div className="sk-review">
              <b>
                {impact.database} · 引用 {impact.refs.length} · 排程 {impact.jobs} · 暂停 {impact.paused} · 未完成{" "}
                {impact.running}
              </b>
              <p>
                检查范围为当前仓库与本机。其他设备和外部脚本需人工核对。删除仅在审核发布后提交本机
                Git，已安装版本不会同步卸载。
              </p>
              <details>
                <summary>查看引用及受管文件 · {impact.files.length} 份</summary>
                <pre>{[...impact.refs, ...impact.files, ...impact.other].join("\n")}</pre>
              </details>
              {impact.blockers.map((v) => (
                <p className="sk-fail" key={v}>
                  {v}
                </p>
              ))}
              {x ? (
                <p>请先处理当前候选</p>
              ) : (
                !impact.blockers.length && (
                  <div className="sk-actions">
                    <label>
                      输入技能标识 {row.id}
                      <input value={typed} onChange={(e) => typeId(e.target.value)} />
                    </label>
                    <button
                      disabled={changed || typed !== row.id}
                      onClick={() =>
                        act("remove", { approved: true, confirmation: typed }, "删除候选已生成，请核对下方审核记录")
                      }
                    >
                      生成删除候选
                    </button>
                  </div>
                )
              )}
              <button
                onClick={() => {
                  inspect(undefined);
                  typeId("");
                }}
              >
                收起检查
              </button>
            </div>
          )}
        </>
      )}
      {!!d.audit?.length && (
        <details>
          <summary>管理记录 · {d.audit.length}</summary>
          {d.audit.map((v, i) => (
            <p key={i}>
              {time(v.at)} · {v.action}
            </p>
          ))}
        </details>
      )}
      {row.archived && <p>已移出常用目录，暂停监控。恢复后会沿用归档前的本机开关。</p>}
      {row.deleted && <p>已从仓库移除。可从下方发布记录生成回滚候选，试用并审核后恢复。</p>}
      {related}
      {src ? (
        <div className="sk-source">
          <p>
            {row.author || "作者未知"}　·　{src.url} {src.path}
          </p>
          <small>
            {d.baseline ? "跟踪起点" : "原作者版本"} {short(base.sha || base.digest)}　最新{" "}
            {short(latest?.sha || latest?.digest)}　{time(d.last)}　{d.watch ? "每天检查" : "监控已暂停"}
          </small>
          {d.error && <p className="sk-fail">{d.error} · 保留上次成功读取的版本</p>}
          {d.changes && (
            <>
              <div className="sk-actions">
                <b>上游差异</b>
                {d.changes.files.map((v) => (
                  <button
                    key={v.path}
                    onClick={() => {
                      pick(v.path);
                      mode(2);
                    }}
                  >
                    {v.kind} {v.path}
                  </button>
                ))}
              </div>
              {!!d.changes.fields.length && <p className="sk-warn">声明变化 · {d.changes.fields.join("、")}</p>}
              {d.changes.license && (
                <details>
                  <summary className="sk-warn">许可已变化</summary>
                  <Diff a={base.license} b={target?.license || ""} />
                </details>
              )}
              {!!d.changes.omitted.length && (
                <details>
                  <summary className="sk-warn">脚本或其他未导入文件发生变化</summary>
                  <pre>{d.changes.omitted.join("\n")}</pre>
                </details>
              )}
              {[...d.changes.errors, ...d.changes.warnings].map((w, i) => (
                <p key={i} className="sk-warn">
                  {w}
                </p>
              ))}
            </>
          )}
          {row.pending && (
            <div className="sk-actions">
              <b className="sk-warn">上游有更新</b>
              {!x ? (
                <button
                  className="primary"
                  disabled={changed}
                  onClick={() => act("merge", {}, "已合并到候选，请核对文件取舍")}
                >
                  三方合并到候选
                </button>
              ) : (
                <small>{x.target?.digest === latest?.digest ? "正在审核此版本" : "已有候选，处理后可合并新版"}</small>
              )}
              {!x && (
                <button
                  disabled={changed}
                  onClick={() => act("ignore", { enabled: true }, "已忽略这一版，仍会检查后续更新")}
                >
                  忽略此版
                </button>
              )}
            </div>
          )}
          {row.ignored && (
            <button disabled={changed} onClick={() => act("ignore", { enabled: false })}>
              恢复此版提醒
            </button>
          )}
        </div>
      ) : (
        <small>
          未关联来源 · {d.author || meta.author || "作者未知"}　
          {row.builtin ? "关联后可每天比较原作者的更新。" : "可在录入公开链接时自动关联。"}
        </small>
      )}
      <details open={meta.errors.length > 0 || !!x || undefined}>
        <summary>
          工具、依赖与许可　
          {meta.errors.length
            ? meta.errors.length + " 项待修正"
            : meta.warnings.length
              ? meta.warnings.length + " 项需核对"
              : ""}
        </summary>
        <Checks meta={meta} />
        <details>
          <summary>
            许可与附件 · {target?.license || meta.license ? "查看许可" : "未识别许可"}　{omit.length} 项不随候选发布
          </summary>
          <pre>{target?.license || meta.license || "请自行核对使用与分发许可"}</pre>
          {omit.length > 0 && (
            <>
              <p>未导入的上游文件和保留在仓库的其他文件</p>
              <pre>{omit.join("\n")}</pre>
            </>
          )}
        </details>
      </details>
      {b.excluded.includes(file) ? (
        <Attachment key={file} id={key} path={file} />
      ) : (
        !hidden &&
        !row.archived && (
          <>
            <div className="sk-bar sr-toolbar">
              <h3>
                {x ? x.origin + " · 候选" : "仓库正文"}
                {changed ? " · 未保存" : ""}
              </h3>
              <div className="sk-actions">
                <select aria-label="文档" value={file} onChange={(e) => pick(e.target.value)}>
                  {paths.map((p) => (
                    <option key={p}>{p}</option>
                  ))}
                </select>
                <button
                  aria-expanded={opened}
                  title="可先选中阅读区的一段文字"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={discuss}
                >
                  {opened ? "收起讨论" : "和 Codex 讨论"}
                </button>
              </div>
            </div>
            {opened && (
              <div className="sr-discuss">
                <div className="sk-bar">
                  <b>和 Codex 讨论 · {file}</b>
                  {!!turns.length && (
                    <button className="link" onClick={() => change({ turns: [], source: saved })}>
                      清空讨论
                    </button>
                  )}
                </div>
                {turns.map((t, i) => (
                  <div key={i} className="sr-turn">
                    <b>{t.question}</b>
                    <p>{t.analysis}</p>
                  </div>
                ))}
                {ai && stale && <p className="sk-warn">文件已变化。旧建议仅供查阅，发送下一问将基于最新保存的文件。</p>}
                {ai && !stale && ai.body !== saved && (
                  <>
                    <details open>
                      <summary>建议改动 · {file}</summary>
                      <Diff a={saved} b={ai.body} />
                    </details>
                    <button
                      disabled={changed}
                      onClick={() => {
                        set(ai.body);
                        mode(0);
                        change({ opened: false });
                      }}
                    >
                      采用到编辑区
                    </button>
                  </>
                )}
                <label>
                  描述问题或继续追问
                  <textarea
                    aria-label="描述问题或继续追问"
                    rows={3}
                    maxLength={4500}
                    value={question}
                    placeholder="实际发生了什么？希望 LOOP 怎么做？例如，只分析误触发原因，先不要改正文。"
                    onChange={(e) => change({ draft: e.target.value })}
                  />
                </label>
                <div className="sk-actions">
                  <button
                    className="primary"
                    disabled={changed || !saved}
                    onClick={() => {
                      const q = question.trim() || "评估适用条件、依赖和风险，提出最小修改和回归用例。";
                      const history = stale ? [] : turns.slice(-3);
                      if (
                        !confirm(
                          "将你的问题、最近讨论与建议稿，以及 " +
                            label +
                            " 的已保存各版本交给本机 Codex CLI，可能发送至模型服务。不附带诊断日志。确认发送？",
                        )
                      )
                        return;
                      run(async () => {
                        const result = await call("suggest", {
                          ...params,
                          path: file,
                          prompt: q,
                          approved: true,
                          conversation: history
                            .map((t) => t.question + "\n" + t.analysis)
                            .join("\n")
                            .slice(-20000),
                          previous: (history.at(-1)?.body.length ?? 0) <= 60000 ? history.at(-1)?.body : undefined,
                        });
                        change({
                          draft: "",
                          turns: [...(stale ? [] : turns), { question: q, ...result }],
                          source: saved,
                        });
                      });
                    }}
                  >
                    {!question.trim() ? "评估与适配" : turns.length ? "继续追问" : "发送给 Codex"}
                  </button>
                  <button
                    onClick={() =>
                      run(
                        () =>
                          navigator.clipboard.writeText(
                            [
                              "请在 LOOP 仓库检查 skills/" + label,
                              "仓库版本 " + short(b.revision),
                              context,
                              question.trim() || ai?.question || "请分析并提供修改和验证建议。",
                              x ? "本机另有尚未发布的候选，请先核对版本。" : "",
                            ]
                              .filter(Boolean)
                              .join("\n"),
                          ),
                        "已复制问题和文件位置，可粘贴到本次对话",
                      )
                    }
                  >
                    复制问题给我
                  </button>
                  <small>{changed ? "先保存候选，再基于新内容追问。" : "讨论仅在本页保留。采用后仍需保存候选。"}</small>
                </div>
              </div>
            )}
            <div className="filters">
              {["阅读", "编辑", "三方对照", "上游改动", "本地改动"].map((t, j) => {
                const i = (j + 4) % 5;
                return i && i < 3 && !base ? null : (
                  <button key={t} aria-pressed={compare === i} onClick={() => mode(i)}>
                    {t}
                  </button>
                );
              })}
            </div>
            {compare === 1 ? (
              <div className="sk-cols">
                {[base?.files, b.files, target?.files].map((p, i) => (
                  <div key={i}>
                    <b>{["原作者基线", "LOOP 仓库", "上游对照版"][i]}</b>
                    <pre>{p?.[file] ?? "无此文件"}</pre>
                  </div>
                ))}
              </div>
            ) : compare === 2 ? (
              <Diff a={base?.files[file] || ""} b={target?.files[file] || ""} />
            ) : compare === 3 ? (
              <Diff a={b.files[file] || ""} b={files[file] || ""} />
            ) : files[file] === undefined ? (
              <p>候选不包含此文件</p>
            ) : compare === 4 ? (
              <Reader key={file} path={label} value={files[file]} />
            ) : (
              <textarea
                aria-label="技能正文"
                spellCheck={false}
                rows={10}
                value={files[file]}
                onChange={(e) => set(e.target.value)}
              />
            )}
            <div className="sk-actions" hidden={compare === 4 && !changed && !x?.conflicts.length}>
              {target && (
                <button
                  onClick={() => {
                    set(target.files[file]);
                    mode(0);
                  }}
                >
                  {target.files[file] == null ? "采用上游删除" : "采用上游文件"}
                </button>
              )}
              {row.builtin && (
                <button
                  onClick={() => {
                    set(b.files[file]);
                    mode(0);
                  }}
                >
                  保留仓库文件
                </button>
              )}
              {old && (
                <button
                  onClick={() => {
                    set(old.body);
                    mode(0);
                  }}
                >
                  载入旧版候选 #{old.no}
                </button>
              )}
              {changed && (
                <button
                  onClick={() => {
                    edit(initial);
                    dirty(false);
                  }}
                >
                  撤销编辑
                </button>
              )}
              <button
                className="primary"
                disabled={!changed && !x?.conflicts.length}
                onClick={() => {
                  if (x?.conflicts.length && !confirm("请逐项核对并确认已处理文件冲突 " + x.conflicts.join("、")))
                    return;
                  act("save", { files, approved: true }, "已保存候选，验证记录需针对新内容重新填写");
                }}
              >
                保存候选
              </button>
            </div>
          </>
        )
      )}
      {x && (
        <div className="sk-review">
          <div className="sk-bar">
            <h3>{x.remove ? "删除候选 · 核对影响与回归后发布" : "试用与发布"}</h3>
            <button
              onClick={() => {
                if (confirm("放弃当前候选和它的试用记录？")) act("discard", {}, "已放弃候选");
              }}
            >
              放弃候选
            </button>
          </div>
          {!x.remove && (
            <>
              <p>在测试设备的 LOOP 设置 → 高级设置 → 技能中，从本机文件安装试用包。试用后可移除个人副本。</p>
              <div className="sk-actions">
                <button
                  disabled={blocked}
                  onClick={() =>
                    run(async () => {
                      const v = await call("trial", params);
                      const a = document.createElement("a");
                      a.download = v.folder + ".zip";
                      a.href = URL.createObjectURL(
                        new Blob([Uint8Array.from(atob(v.data), (c) => c.charCodeAt(0))], {
                          type: "application/zip",
                        }),
                      );
                      a.click();
                      setTimeout(() => URL.revokeObjectURL(a.href), 3000);
                      await done(v.detail);
                    }, "已导出独立试用包，请在测试设备上验证")
                  }
                >
                  下载试用包
                </button>
                <button disabled={changed} onClick={() => track("")}>
                  实时追踪 →
                </button>
                <code>user:{d.folder}</code>
              </div>
              {d.matches.length ? (
                d.matches.map((m) => (
                  <button key={m.run + m.at} onClick={() => track(m.device, m.run)}>
                    {time(m.at)} · {m.device.slice(0, 10)} · {m.verdict || "待校准"} →
                  </button>
                ))
              ) : (
                <small>未找到匹配此版本的加载记录。开启设备追踪后执行任务，返回刷新即可核对。</small>
              )}
            </>
          )}
          {ready ? (
            <>
              <p className="sk-ok">
                {x.proof!.reviewer} 已确认通过 · {time(x.proof!.at)}
              </p>
              <p>
                {x.proof!.test}
                {"\n"}
                {x.proof!.regression}
              </p>
              <button
                className="primary"
                onClick={() => {
                  if (
                    confirm(
                      "已核对许可、权限、依赖与回归记录。确认" +
                        (x.remove ? "删除该技能受管文档并" : "") +
                        "提交至本机 Git？内容相同只更新跟踪基线。不会推送或发版。",
                    )
                  )
                    act("publish", { approved: true }, "已更新本机基线，未推送或发版");
                }}
              >
                确认发布到本机仓库
              </button>
            </>
          ) : (
            <>
              <div className="sk-cols">
                {[
                  ["审核人", reviewer, who],
                  ["试用场景和结果", test, record],
                  ["回归用例和结果", regression, check],
                ].map(([title, v, fn]) => (
                  <label key={String(title)}>
                    {String(title)}
                    <input value={String(v)} onChange={(e) => (fn as (s: string) => void)(e.target.value)} />
                  </label>
                ))}
              </div>
              <div className="sk-actions">
                <label className="sk-agree">
                  <input type="checkbox" checked={pass} onChange={(e) => approve(e.target.checked)} />
                  已实测，试用和回归均通过
                </label>
                <button
                  disabled={
                    blocked ||
                    (!x.remove && !x.exported) ||
                    !pass ||
                    !reviewer.trim() ||
                    !test.trim() ||
                    !regression.trim()
                  }
                  onClick={() => act("verify", { reviewer, test, regression, approved: true }, "验证记录已保存")}
                >
                  登记验证
                </button>
              </div>
            </>
          )}
        </div>
      )}
      <details>
        <summary>发布与回滚 · {d.history.length} 次本机提交</summary>
        {d.history.map((h) => (
          <div key={h.sha} className="sk-source">
            <b>
              {h.origin} · {short(h.sha)}
            </b>
            <p>
              {time(h.at)}　{h.proof.reviewer}　{h.proof.test}　{h.proof.regression}
            </p>
            <button
              disabled={!!x || changed || h.after !== b.revision}
              onClick={() => act("rollback", { sha: h.sha }, "已生成回滚候选，需重新验证")}
            >
              生成回滚候选
            </button>
          </div>
        ))}
        {!d.history.length && <p>尚无通过此处提交的版本</p>}
      </details>
    </div>
  );
}
