import { useState, useMemo, useEffect, useRef } from "react";
import { Marked } from "marked";
import DOMPurify from "dompurify";
import type { Row } from "./skill-library";
import type { Builtin } from "./skill-files";
import platforms from "../../../src/loop/platforms.json";
const main = "SKILL.md";
export const labels: Record<string, string> = {
  general: "通用方法",
  operations: "运营",
  platforms: "平台知识",
  execution: "执行",
  learning: "学习",
  ai: "对话专项",
  ...Object.fromEntries(platforms.map((p) => [p.id, "平台操作 · " + p.name])),
};
export const category = (key: string) => labels[key.split("/")[0]] || key;
function platformKey(key:string) {
  const [group,name]=key.split("/");
  if(key==="ai/xhs-copy") return "xhs";
  return group==="platforms" ? name : platforms.find(p=>p.id===group)?.id;
}
export function SkillLinks({rows,selected,choose}:{rows:Row[];selected:string;choose:(row:Row)=>void}) {
  const current=rows.find(r=>r.key===selected);
  const platform=platformKey(selected);
  if(!current||!platform)return null;
  const related=rows.filter(r=>r.key!==selected&&r.builtin&&platformKey(r.key)===platform);
  return <div className="sr-links">
    <b>调用方式　<code>{current.id}</code></b>
    <p>{current.disabled?"本机已停用，请先核对客户端开关。":!current.builtin?"当前仓库没有这项技能，候选尚不能调用。":
      selected.startsWith("platforms/")?"手选或通过 use_skill 加载平台知识，按需用 skill_file 查参考资料。阅读说明不会启动手机操作。":
      selected==="ai/xhs-copy"?"手选或通过 use_skill 读取写作方法，拟稿和发布分开处理。":
      current.runs?"use_skill 读取说明。立即执行用 run_skill，定时安排用 assign。执行前仍需核对设备、账号与授权。":
      "可通过 use_skill 读取说明。尚未声明关联的手机流程。"}</p>
    {!!related.length&&<div className="sk-actions"><small>同平台 · 按需选用</small>
      {related.map(r=><button key={r.key} title={r.id} onClick={()=>choose(r)}>
        {r.key.startsWith("platforms/")?"平台知识 · "+r.name:r.name}
      </button>)}
    </div>}
  </div>;
}
export function includesRow(r: Row, q: string) {
  return [r.id, r.name, r.author, r.key, category(r.key), ...r.documents, ...r.attachments]
    .join(" ")
    .toLowerCase()
    .includes(q.trim().toLowerCase());
}
const parser = new Marked({
  gfm: true,
  renderer: {
    html({ text }) {
      return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    },
    image({ text }) {
      return "[图片] " + text.replaceAll("<", "&lt;");
    },
  },
});
export function Reader({ value, path }: { value: string; path: string }) {
  const [raw, source] = useState(false);
  const content = useMemo(() => {
    if (raw || !path.endsWith(".md")) return;
    const yaml = value.match(/^---[ \t]*\n[\s\S]*?\n---[ \t]*(?:\n|$)/)?.[0];
    try {
      const html = parser.parse(value.slice(yaml?.length || 0), { async: false });
      return {
        yaml,
        html: DOMPurify.sanitize(html, {
          ALLOWED_TAGS: [
            "p",
            "br",
            "h1",
            "h2",
            "h3",
            "h4",
            "h5",
            "h6",
            "ul",
            "ol",
            "li",
            "table",
            "thead",
            "tbody",
            "tr",
            "th",
            "td",
            "strong",
            "b",
            "i",
            "em",
            "del",
            "code",
            "pre",
            "blockquote",
            "hr",
          ],
          ALLOWED_ATTR: [],
          ALLOW_DATA_ATTR: false,
          ALLOW_ARIA_ATTR: false,
        }),
      };
    } catch {
      return;
    }
  }, [raw, value, path]);
  return (
    <div className="sr-reading" aria-label="文档阅读区">
      <div className="sr-line">
        <code>
          {path} · {value.length.toLocaleString()} 字符
        </code>
        {path.endsWith(".md") && (
          <button className="link" onClick={() => source(!raw)}>
            {raw ? "阅读排版" : "查看原文"}
          </button>
        )}
      </div>
      {content ? (
        <>
          {content.yaml && (
            <details>
              <summary>文件头与调用条件</summary>
              <pre>{content.yaml}</pre>
            </details>
          )}
          <div className="sr-md" dangerouslySetInnerHTML={{ __html: content.html }} />
        </>
      ) : (
        <pre className="sr-full">{value}</pre>
      )}
    </div>
  );
}
type TreeProps = {
  rows: Row[];
  selected?: string;
  file: string;
  open: (r: Row, file: string) => void;
  query: string;
  empty: string;
  status?: (r: Row) => string;
  tone?: (r: Row) => string;
};
function Files({
  row,
  paths,
  prefix = "",
  active,
  open,
}: {
  row: Row;
  paths: string[];
  prefix?: string;
  active?: string;
  open: TreeProps["open"];
}) {
  const parts = [...new Set(paths.map((p) => p.slice(prefix.length).split("/")[0]))];
  return (
    <div className="sr-files">
      {parts
        .sort((a, b) => (a === main ? -1 : b === main ? 1 : a.localeCompare(b)))
        .map((name) => {
          const full = prefix + name;
          const children = paths.filter((p) => p.startsWith(full + "/"));
          if (children.length)
            return (
              <details key={full} open>
                <summary>{name}/</summary>
                <Files {...{ row, paths: children, prefix: full + "/", active, open }} />
              </details>
            );
          const other = row.attachments.includes(full);
          return (
            <button
              key={full}
              className="sr-leaf"
              aria-pressed={active === full}
              disabled={other && !/\.(yaml|json|yml|ts|html)$/i.test(full)}
              title={other ? "只读附件 · " + full : full}
              onClick={() => open(row, full)}
            >
              {name}
              {other && <small>附件</small>}
            </button>
          );
        })}
    </div>
  );
}
export function SkillTree({ rows, selected, file, open, query, empty, status, tone }: TreeProps) {
  const [expanded, set] = useState<string[]>([]),
    [folded, fold] = useState<string[]>([]);
  const pane = useRef<HTMLDivElement>(null);
  const sections = [...new Set(rows.map((r) => r.key.split("/")[0]))];
  useEffect(() => {
    if (!selected) return;
    set((xs) => (xs.includes(selected) ? xs : [...xs, selected]));
    fold((xs) => xs.filter((x) => x !== selected.split("/")[0]));
  }, [selected]);
  useEffect(() => {
    const el =
      pane.current?.querySelector<HTMLElement>(".sr-leaf[aria-pressed=true]") ??
      pane.current?.querySelector<HTMLElement>(".sr-entry[aria-pressed=true]");
    if (el && pane.current) {
      const box = pane.current.getBoundingClientRect(),
        item = el.getBoundingClientRect();
      if (item.top < box.top || item.bottom > box.bottom)
        pane.current.scrollTop += item.top - box.top - Math.min(105, box.height / 3);
    }
  }, [selected, query, file, expanded, folded]);
  return (
    <>
      <div className="sr-line">
        <small>skills/ · {rows.length} 项</small>
        <button
          className="link"
          onClick={() => {
            fold([]);
            set(rows.map((r) => r.key));
          }}
        >
          全部展开
        </button>
        <button
          className="link"
          onClick={() => {
            fold(sections);
            set([]);
          }}
        >
          收起
        </button>
      </div>
      <div className="sk-scroll sr-tree" ref={pane} aria-label="内置技能目录">
        {sections.map((group) => {
          const entries = rows.filter((r) => r.key.startsWith(group + "/")),
            closed = folded.includes(group) && !query;
          return (
            <div key={group}>
              <button
                className="sr-group"
                aria-expanded={!closed}
                onClick={() => fold(closed ? folded.filter((x) => x !== group) : [...folded, group])}
              >
                {closed ? "▸" : "▾"} {category(group)} <code>{group}/</code>
                <small>{entries.length}</small>
              </button>
              {!closed &&
                entries.map((r) => {
                  const active = r.key === selected,
                    opened = expanded.includes(r.key) || !!query;
                  const paths = [...r.documents, ...r.attachments],
                    slug = r.key.split("/")[1];
                  return (
                    <div className="sr-branch" key={r.key}>
                      <div className="sr-line">
                        {!r.flat && (
                          <button
                            className="sr-fold"
                            aria-label={"展开目录 " + r.key}
                            aria-expanded={opened}
                            onClick={() =>
                              set(opened ? expanded.filter((x) => x !== r.key) : [...expanded, r.key])
                            }
                          >
                            {opened ? "▾" : "▸"}
                          </button>
                        )}
                        <button
                          className="sr-entry"
                          aria-pressed={active}
                          onClick={() => {
                            set((xs) => [...new Set([...xs, r.key])]);
                            open(r, main);
                          }}
                        >
                          <span>
                            {r.name}
                            <small>
                              {slug}
                              {r.flat ? ".md" : "/"}
                            </small>
                          </span>
                          {status && <small className={tone?.(r)}>{status(r)}</small>}
                        </button>
                      </div>
                      {!r.flat && opened && (
                        <Files row={r} paths={paths} active={active ? file : undefined} open={open} />
                      )}
                    </div>
                  );
                })}
            </div>
          );
        })}
        {!rows.length && <p>{empty}</p>}
      </div>
    </>
  );
}
export function Attachment({ id, path }: { id: string; path: string }) {
  const [text, show] = useState("读取中…");
  useEffect(() => {
    let active = true;
    fetch("/api", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ space: "demo", skills: { op: "attachment", key: id, path } }),
    })
      .then((r) => r.json())
      .then((v) => {
        if (active) show(v.error || v.body);
      })
      .catch(() => {
        if (active) show("读取附件失败，请重新选择");
      });
    return () => {
      active = false;
    };
  }, [id, path]);
  return (
    <>
      <small>只读附件 · 不运行代码</small>
      <Reader path={id + "/" + path} value={text} />
    </>
  );
}
export function Browser({ open, initial }: { open: () => void; initial?: string }) {
  const [rows, list] = useState<Row[]>([]),
    [b, read] = useState<Builtin>(),
    [path, pick] = useState(main),
    [query, search] = useState(""),
    [error, fail] = useState("");
  const seq = useRef(0);
  async function get(op: string, key?: string) {
    const r = await fetch("/api", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ space: "demo", skills: { op, key } }),
    });
    const data = await r.json();
    if (!r.ok) throw Error(data.error || "读取失败");
    return data;
  }
  async function choose(row: Row, file: string) {
    const id = ++seq.current;
    fail("");
    try {
      const data = await get("read", row.key);
      if (id === seq.current) {
        read(data.b);
        pick(file);
      }
    } catch (e) {
      if (id === seq.current) fail((e as Error).message);
    }
  }
  useEffect(() => {
    get("list")
      .then(({ rows }: { rows: Row[] }) => {
        list(rows);
        const first = initial ? rows.find((r) => r.id === initial || r.key === initial) : rows[0];
        if (first) choose(first, main);
        else if (initial) fail("未找到该内置技能，请从左侧目录选择。");
      })
      .catch((e) => fail(e.message));
  }, [initial]);
  return (
    <div className="sk">
      <div className="sk-bar">
        <p>示例工作区只读。编辑和讨论请切换到本地。</p>
        <button
          onClick={() => {
            if (b) {
              sessionStorage.setItem("lib.key", b.key);
              sessionStorage.setItem("lib.file", path);
            }
            open();
          }}
        >
          切换到本地工作区
        </button>
      </div>
      <div className="sk-grid">
        <div className="sk-list">
          <input
            type="search"
            aria-label="搜索技能"
            placeholder="搜索技能或文件"
            value={query}
            onChange={(e) => search(e.target.value)}
          />
          <SkillTree
            rows={rows.filter((r) => includesRow(r, query))}
            selected={b?.key}
            file={path}
            open={choose}
            query={query}
            empty="没有匹配的技能"
          />
        </div>
        <div className="sk-card">
          {error && <p role="alert">{error}</p>}
          {b && (
            <>
              <h2>{rows.find((r) => r.key === b.key)?.name}</h2>
              <SkillLinks rows={rows} selected={b.key} choose={r=>{if(!includesRow(r,query))search("");choose(r,main)}}/>
              {b.excluded.includes(path) ? (
                <Attachment key={b.key + path} id={b.key} path={path} />
              ) : (
                <Reader
                  key={b.key + path}
                  value={b.files[path]}
                  path={b.flat ? b.key + ".md" : b.key + "/" + path}
                />
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
