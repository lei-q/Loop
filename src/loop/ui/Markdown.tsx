import { memo, useState, type ReactNode } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { marked, type MarkedToken, type Token, type Tokens } from "marked";
import { readableReply, replyBody } from "../replyBlocks";

// Neither model replies nor workspace documents are trusted. Never use marked's
// HTML renderer: only the elements below can be created, with explicit props.
function webUrl(value: string) {
  if (!/^https?:\/\/[^/\\\s]/i.test(value) || /[\s\\\x00-\x1f]/.test(value)) return;
  try {
    const url = new URL(value);
    if (!url.username && !url.password) return url;
  } catch { /* Incomplete destinations are common during streaming. */ }
}

function imageUrl(src: string) {
  if (/^data:image\/(?:png|jpe?g|webp|gif|avif);base64,[a-z0-9+/]+=*$/i.test(src)) return src;
  const url = webUrl(src);
  if (url?.protocol !== "https:") return;
  // In particular, don't let Markdown access the WebView's local asset protocol.
  const host = url.hostname.replace(/\.$/, "");
  if (!host.includes(".") || /(?:^|\.)(?:localhost|local)$|^\d+\.\d+\.\d+\.\d+$/.test(host)) return;
  return url.href;
}

function ReplyImage({ src, alt, title }: { src: string; alt: string; title?: string | null }) {
  const [failed, setFailed] = useState<string>();
  const url = imageUrl(src);
  if (!url || failed === url) return <span className="md-image-fallback">{alt || "图片"}（{url ? "加载失败" : "未加载"}）</span>;
  return <img className="md-image" src={url} alt={alt} title={title ?? undefined} loading="lazy"
    decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(url)} />;
}

export function ReplyImages({ images }: { images?: string[] | null }) {
  return images?.map((src, i) => <ReplyImage key={i} src={src} alt="Alma 生成图片" />);
}

function link(token: Tokens.Link, key: number, label: ReactNode) {
  // Extended GFM autolinks can swallow the next sentence in Chinese prose.
  const suffix = token.autolink && token.raw === token.text ? token.text.match(/[，。；！？）」】].*$/)?.[0] : "";
  const url = webUrl(suffix ? token.href.slice(0, -suffix.length) : token.href);
  if (!url) return label;
  const href = url.href;
  return <span key={key}><a className="md-a" href={href} title={href} target="_blank" rel="noopener noreferrer"
    onClick={event => {
      if (!isTauri()) return;
      event.preventDefault();
      void openUrl(href).catch(() => window.open(href, "_blank", "noopener,noreferrer"));
    }}>{suffix ? token.text.slice(0, -suffix.length) : label}</a>{suffix}</span>;
}

const note = /^(?:\*\*)?(结论|建议|请确认|待确认|需要你确认|注意|风险)(?:\*\*[：:]|[：:]\*\*|[：:])\s*(.+)$/;

function renderMarkdown(source: string, names: string[]): ReactNode {
  const known = [...new Set(names.filter(Boolean).map(n => `@${n.replace(/^@/, "")}`))].sort((a, b) => b.length - a.length);
  const mentions = known.length && new RegExp(`(${known.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "g");
  const render = (tokens: Token[]): ReactNode => tokens.map((token, key) => draw(token as MarkedToken, key));

  function draw(t: MarkedToken, key: number): ReactNode {
    switch (t.type) {
      case "space": case "def": return null;
      case "br": return <br key={key}/>;
      case "hr": return <hr key={key} className="md-hr"/>;
      case "text":
        if (t.tokens) return render(t.tokens);
        if (!mentions || !t.text.includes("@")) return t.text;
        return t.text.split(mentions).map((part, i) => i % 2 ? <span key={i} className="at">{part}</span> : part);
      case "escape": return t.text;
      case "html": return t.block ? <p key={key} className="md-literal">{t.text}</p> : t.text;
      case "paragraph": {
        // Preserve Loop's conclusion / confirmation callouts, even next to a soft break.
        if (!/^(?:\*\*)?(?:结论|建议|请确认|待确认|需要你确认|注意|风险)(?:\*\*)?[：:]/m.test(t.text)) {
          return <p key={key}>{render(t.tokens)}</p>;
        }
        return t.text.split("\n").map((line, i) => {
          const match = line.match(note);
          const body = render(marked.Lexer.lexInline(match?.[2] ?? line));
          if (!match) return <p key={i}>{body}</p>;
          const tone = /确认/.test(match[1]) ? "ask" : /注意|风险/.test(match[1]) ? "warn" : "key";
          return <div key={i} className={`md-note ${tone}`}><strong>{match[1]}</strong> {body}</div>;
        });
      }
      case "heading": {
        const Tag = (["h3", "h4", "h5", "h6"] as const)[Math.min(t.depth, 4) - 1];
        return <Tag key={key} className="md-h">{render(t.tokens)}</Tag>;
      }
      case "strong": return <strong key={key} className="md-b">{render(t.tokens)}</strong>;
      case "em": return <em key={key}>{render(t.tokens)}</em>;
      case "del": return <del key={key}>{render(t.tokens)}</del>;
      case "codespan": return <code key={key} className="md-ic">{t.text}</code>;
      case "code": return <pre key={key} className="md-code" tabIndex={0}><code>{t.text}</code></pre>;
      case "blockquote": return <blockquote key={key} className="md-quote">{render(t.tokens)}</blockquote>;
      case "list": {
        const List = t.ordered ? "ol" : "ul";
        return <List key={key} className="md-list" start={t.start === "" ? undefined : t.start}>{render(t.items)}</List>;
      }
      case "list_item": return <li key={key}>{render(t.tokens)}</li>;
      case "checkbox": return <input key={key} type="checkbox" checked={t.checked} disabled/>;
      case "table": {
        const cells = (row: Tokens.TableCell[]) => row.map((cell, i) => {
          const Cell = cell.header ? "th" : "td";
          return <Cell key={i} scope={cell.header ? "col" : undefined} style={{ textAlign: cell.align ?? undefined }}>{render(cell.tokens)}</Cell>;
        });
        return <table key={key} className="md-table" tabIndex={0}>
          <thead><tr>{cells(t.header)}</tr></thead>
          <tbody>{t.rows.map((row, i) => <tr key={i}>{cells(row)}</tr>)}</tbody>
        </table>;
      }
      case "image": return <ReplyImage key={key} src={t.href} alt={t.text} title={t.title}/>;
      case "link": return link(t, key, t.autolink ? t.text : render(t.tokens));
    }
  }

  try {
    return render(marked.lexer(source, { gfm: true, breaks: true }));
  } catch {
    return <p className="md-literal">{source}</p>;
  }
}

type Props = { text: string; names?: string[]; chat?: boolean; streaming?: boolean };

// The chat rebuilds the names array on every delta. Don't re-parse older replies.
export const Markdown = memo(function Markdown({ text, names = [], chat, streaming }: Props) {
  const source = readableReply(chat ? replyBody(text, streaming) : text);
  return <>{renderMarkdown(source, names)}</>;
}, (a, b) => a.text === b.text && a.chat === b.chat && a.streaming === b.streaming &&
  (a.names === b.names || (!!a.names && a.names.length === b.names?.length && a.names.every((n, i) => n === b.names![i]))));
