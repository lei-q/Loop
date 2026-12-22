import { readableReply } from "../replyBlocks";
import React from "react";
import { openUrl } from "@tauri-apps/plugin-opener";

/**
 * Just enough Markdown for Loop's answers (documents from 写文档, sources from 网页搜索):
 * headings, lists, tables, quotes, fenced code, **bold**, `code` and links. Text is never
 * injected as HTML.
 */
/** Names to highlight (「@树语」…) while one Markdown renders; set at the top of a render. */
let NAMES: string[] = [];

/** Plain text with the known「@」names marked. */
function marked(t: string, key: number): React.ReactNode[] {
  if (!NAMES.length || !t.includes("@")) return [t];
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return t.split(new RegExp(`(${NAMES.map(esc).join("|")})`, "g")).map((p, i) => (NAMES.includes(p) ? <span key={`${key}-${i}`} className="at">{p}</span> : p));
}

export function Markdown({ text, names = [] }: { text: string; names?: string[] }) {
  NAMES = [...new Set(names.filter(Boolean).map((n) => `@${n.replace(/^@/, "")}`))].sort((a, b) => b.length - a.length);
  const lines = readableReply(text).replace(/\r\n/g, "\n").split("\n");
  const out: React.ReactNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (/^```/.test(l)) {
      const body: string[] = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) body.push(lines[i]);
      i++;
      out.push(<pre key={out.length} className="md-code"><code>{body.join("\n")}</code></pre>);
      continue;
    }
    const h = l.match(/^(#{1,4})\s+(.*)/);
    if (h) {
      const Tag = (["h3", "h4", "h5", "h6"] as const)[h[1].length - 1];
      out.push(<Tag key={out.length} className="md-h">{inline(h[2])}</Tag>);
      i++;
      continue;
    }
    if (/^\s*([-*+]|\d+[.)])\s+/.test(l)) {
      const ordered = /^\s*\d+[.)]/.test(l);
      const items: string[] = [];
      for (; i < lines.length && /^\s*([-*+]|\d+[.)])\s+/.test(lines[i]); i++) items.push(lines[i].replace(/^\s*([-*+]|\d+[.)])\s+/, ""));
      const List = ordered ? "ol" : "ul";
      out.push(<List key={out.length} className="md-list">{items.map((t, k) => <li key={k}>{inline(t)}</li>)}</List>);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(l) && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1] ?? "")) {
      const cells = (s: string) => s.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const head = cells(l);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]); i++) rows.push(cells(lines[i]));
      out.push(
        <table key={out.length} className="md-table">
          <thead><tr>{head.map((c, k) => <th key={k}>{inline(c)}</th>)}</tr></thead>
          <tbody>{rows.map((r, k) => <tr key={k}>{r.map((c, j) => <td key={j}>{inline(c)}</td>)}</tr>)}</tbody>
        </table>,
      );
      continue;
    }
    if (/^>\s?/.test(l)) {
      const q: string[] = [];
      for (; i < lines.length && /^>\s?/.test(lines[i]); i++) q.push(lines[i].replace(/^>\s?/, ""));
      out.push(<blockquote key={out.length} className="md-quote">{q.map((t, k) => <p key={k}>{inline(t)}</p>)}</blockquote>);
      continue;
    }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(l)) {
      out.push(<hr key={out.length} className="md-hr" />);
      i++;
      continue;
    }
    const note=l.replace(/^\*\*([^*：:]+)(?:\*\*[：:]|[：:]\*\*)/,"$1：")
      .match(/^(结论|建议|请确认|待确认|需要你确认|注意|风险)[：:]\s*(.+)$/);
    if (note) {
      const tone=/确认/.test(note[1])?"ask":/注意|风险/.test(note[1])?"warn":"key";
      out.push(<div key={out.length} className={"md-note "+tone}><strong>{note[1]}</strong> {inline(note[2])}</div>);
    } else if (l.trim()) out.push(<p key={out.length} style={{ margin: "0 0 6px" }}>{inline(l)}</p>);
    i++;
  }
  return <>{out}</>;
}

/** **bold**, `code`, [text](url) and bare URLs. */
function inline(s: string): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const re = /\*\*([^*]+)\*\*|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|(https?:\/\/[^\s)）」，。]+)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    if (m.index > last) out.push(...marked(s.slice(last, m.index), out.length));
    const k = out.length;
    if (m[1]) out.push(<b key={k} className="md-b">{m[1]}</b>);
    else if (m[2]) out.push(<code key={k} className="md-ic">{m[2]}</code>);
    else {
      const href = m[4] ?? m[5];
      out.push(<a key={k} className="md-a" title={href} onClick={() => openUrl(href).catch(() => window.open(href, "_blank"))}>{m[3] ?? href}</a>);
    }
    last = m.index + m[0].length;
  }
  if (last < s.length) out.push(...marked(s.slice(last), out.length));
  return out;
}
