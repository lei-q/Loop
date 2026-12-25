import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Idea, IdeaReading, IdeaArticle, IdeaBlock, SpaceProps } from "../sdk";
import { Clip, type Pick, type Segment } from "./Clip";
import { source } from "./Poster";

type Api = NonNullable<SpaceProps["creative"]>;
export type ReadingCache = Map<string, Promise<IdeaReading>>;
type Props = { item: Idea; api: Api; cache: ReadingCache; children: ReactNode; note: string; close: () => void };
type Page = Props & { index: number; switchLink: (n: number) => void; add: (pick: Pick) => void };

function Photo({
  page,
  slot,
  alt,
  fallback,
  video,
}: {
  page: Page;
  slot?: number;
  alt: string;
  fallback?: string;
  video?: string;
}) {
  const box = useRef<HTMLElement>(null);
  const lightbox = useRef<HTMLDialogElement>(null);
  const [src, setSrc] = useState(fallback);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [playing, setPlaying] = useState<{ initial?: Segment }>();
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (slot == null || !page.api.photo) return;
    let active = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        observer.disconnect();
        page.api.photo!(page.item.id, page.index, slot).then(
          (data) => {
            if (active) setSrc(data);
          },
          () => {
            if (active) setFailed(true);
          },
        );
      },
      { rootMargin: "700px" },
    );
    observer.observe(box.current!);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [slot, retry, page.item.id, page.index]);
  const description = alt || "帖子配图";
  const label = slot == null ? "封面" : "图 " + (slot + 1);
  function pick() {
    const img = box.current!.querySelector("img")!;
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
    canvas.width = Math.round(img.naturalWidth * scale);
    canvas.height = Math.round(img.naturalHeight * scale);
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const image =
      src?.startsWith("data:image/jpeg;base64,") && scale === 1 ? src : canvas.toDataURL("image/jpeg", 0.86);
    page.add({
      label,
      text: label + " · " + description,
      images: [image],
      jump: () => box.current?.scrollIntoView({ block: "center" }),
    });
    lightbox.current?.close();
  }
  return (
    <figure className="reading-photo" ref={box}>
      {video && playing ? (
        <Clip
          src={video}
          name={"视频 " + ((slot ?? 0) + 1)}
          add={page.add}
          close={() => setPlaying(undefined)}
          initial={playing.initial}
          restore={(initial) => setPlaying({ initial })}
        />
      ) : (
        <>
          {src && (
            <button
              className="reading-zoom"
              aria-label={"放大" + description}
              onClick={() => lightbox.current?.showModal()}
            >
              <img
                src={src}
                alt={description}
                onLoad={() => setReady(true)}
                onError={() => {
                  setSrc(undefined);
                  setFailed(true);
                }}
              />
            </button>
          )}
          {src && ready && (
            <button className="reading-pick" onClick={pick}>
              ＋ 引用图片
            </button>
          )}
          {video && (
            <button className="reading-play" onClick={() => setPlaying({})}>
              ▶ 播放与截取
            </button>
          )}
          {failed ? (
            <figcaption>
              {!src && description}
              <button
                className="btn sm"
                onClick={() => {
                  setFailed(false);
                  setRetry((r) => r + 1);
                }}
              >
                {src ? "重新加载大图" : "重试加载图片"}
              </button>
            </figcaption>
          ) : (
            !src && <span>正在加载图片…</span>
          )}
        </>
      )}
      <dialog
        className="reading-lightbox"
        ref={lightbox}
        aria-label="查看大图"
        onClose={(e) => e.stopPropagation()}
        onClick={() => lightbox.current?.close()}
      >
        {src && <img src={src} alt={description} />}
        <button className="btn reading-dismiss" aria-label="关闭大图">
          ×
        </button>
        <button
          className="reading-pick"
          onClick={(e) => {
            e.stopPropagation();
            pick();
          }}
        >
          ＋ 引用图片
        </button>
      </dialog>
    </figure>
  );
}

function richText(block: IdeaBlock, text: string) {
  const breaks = [...text.matchAll(/\r?\n(?:[ \t]*\r?\n)+/g)];
  if (!breaks.length && (!block.styles?.length || text !== block.text)) return text;
  const styles = (text === block.text ? (block.styles ?? []) : []).filter(
    (s) =>
      Number.isInteger(s.offset) &&
      s.offset >= 0 &&
      s.offset < text.length &&
      Number.isInteger(s.length) &&
      s.length > 0,
  );
  const cuts = [
    ...new Set([
      0,
      text.length,
      ...breaks.flatMap((b) => [b.index!, b.index! + b[0].length]),
      ...styles.flatMap((s) => [s.offset, Math.min(text.length, s.offset + s.length)]),
    ]),
  ].sort((a, b) => a - b);
  return cuts.slice(0, -1).map((start, i) => {
    const marks = styles.filter((s) => s.offset <= start && s.offset + s.length > start).map((s) => s.style);
    let value: ReactNode = text.slice(start, cuts[i + 1]);
    if (breaks.some((b) => b.index === start))
      return (
        <span className="reading-gap" key={start}>
          {value}
        </span>
      );
    if (marks.includes("BOLD")) value = <strong>{value}</strong>;
    if (marks.includes("ITALIC")) value = <em>{value}</em>;
    if (marks.includes("CODE")) value = <code>{value}</code>;
    if (marks.includes("STRIKETHROUGH")) value = <s>{value}</s>;
    return <span key={start}>{value}</span>;
  });
}

type Translations = Map<string, string>;
function Article({ article, page, translations }: { article: IdeaArticle; page: Page; translations?: Translations }) {
  const translate = (t: string) => translations?.get(t) ?? t;
  const elements: ReactNode[] = [];
  const blocks = article.blocks;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const text = richText(block, translate(block.text));
    switch (block.kind) {
      case "header-one":
      case "header-two":
        elements.push(<h3 key={i}>{text}</h3>);
        break;
      case "header-three":
      case "header-four":
        elements.push(<h4 key={i}>{text}</h4>);
        break;
      case "blockquote":
        elements.push(<blockquote key={i}>{text}</blockquote>);
        break;
      case "code-block":
        elements.push(
          <pre key={i}>
            <code>{block.text}</code>
          </pre>,
        );
        break;
      case "ordered-list-item":
      case "unordered-list-item": {
        const List = block.kind === "ordered-list-item" ? "ol" : "ul";
        const start = i;
        while (blocks[i + 1]?.kind === block.kind) i++;
        elements.push(
          <List key={start}>
            {blocks.slice(start, i + 1).map((b, n) => (
              <li key={n}>{richText(b, translate(b.text))}</li>
            ))}
          </List>,
        );
        break;
      }
      case "image":
        elements.push(
          <Photo
            key={i}
            page={page}
            slot={block.image}
            alt={block.text}
            video={block.video}
            fallback={
              block.image === 0 && !page.index && !page.item.customCover ? (page.item.cover ?? undefined) : undefined
            }
          />,
        );
        break;
      case "missing":
        elements.push(<small key={i}>{text}</small>);
        break;
      case "divider":
        elements.push(<hr key={i} />);
        break;
      case "tweet":
        elements.push(
          <button className="btn sm" key={i} onClick={() => page.api.open("https://x.com/i/status/" + block.text)}>
            查看引用的 X 帖子 ↗
          </button>,
        );
        break;
      default:
        elements.push(<p key={i}>{text}</p>);
    }
  }
  return (
    <>
      <div className="reading-by">{[article.author, article.kind].filter(Boolean).join(" · ")}</div>
      {article.title && <h2>{translate(article.title)}</h2>}
      {elements}
      {article.truncated && <small>内容过长，剩余部分请打开原帖阅读。</small>}
    </>
  );
}

function batches(data: IdeaReading) {
  const groups: string[][] = [];
  const texts = new Set<string>();
  for (const article of [data.content, data.quote])
    if (article) {
      texts.add(article.title);
      for (const b of article.blocks) if (!["code-block", "image", "missing"].includes(b.kind)) texts.add(b.text);
    }
  let size = 0;
  for (const text of texts) {
    if (!/[A-Za-z]{2}/.test(text) || /^https?:\/\/\S+$/.test(text)) continue;
    const chunks = Array.from(text);
    for (let i = 0; i < chunks.length; i += 2400) {
      const part = chunks.slice(i, i + 2400).join("");
      if (!groups.length || size + part.length > 3000 || groups[groups.length - 1].length >= 36) {
        groups.push([]);
        size = 0;
      }
      groups[groups.length - 1].push(part);
      size += part.length;
    }
  }
  return { groups, texts };
}

function ReadingPage(props: Omit<Page, "add">) {
  const { item, api, cache, index } = props;
  const article = useRef<HTMLElement>(null);
  const [picks, setPicks] = useState<Pick[]>([]);
  const [notice, notify] = useState("");
  const [sending, send] = useState(false);
  const [selection, select] = useState<{ left: number; top: number; pick: Pick }>();
  const [local, setLocal] = useState<{ src: string; file: File; initial?: Segment }>();
  function loadFile(file: File, initial?: Segment) {
    setLocal({ src: URL.createObjectURL(file), file, initial });
    article.current?.scrollTo({ top: 0 });
  }
  useEffect(
    () => () => {
      if (local) URL.revokeObjectURL(local.src);
    },
    [local],
  );
  useEffect(() => {
    const clear = () => {
      if (window.getSelection()?.isCollapsed) select(undefined);
    };
    document.addEventListener("selectionchange", clear);
    return () => document.removeEventListener("selectionchange", clear);
  }, []);
  function add(pick: Pick) {
    if (sending) return;
    if (picks.some((p) => p.text === pick.text)) return notify("这条引用已在下方");
    if (picks.reduce((n, p) => n + p.images.length, pick.images.length) > 10)
      return notify("每条消息最多附 10 张图片，视频片段占 3 张。");
    setPicks([...picks, pick]);
    notify("");
    select(undefined);
    window.getSelection()?.removeAllRanges();
  }
  const page = { ...props, add };
  const key = [item.id, index, item.links[index]].join("|");
  const [result, setResult] = useState<IdeaReading | null>();
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [translated, setTranslated] = useState<Translations>(new Map());
  const [showChinese, setChinese] = useState(false);
  const [progress, setProgress] = useState("");
  const [complete, setComplete] = useState(false);
  const generation = useRef(0);
  const plan = useMemo(() => result && batches(result), [result]);
  useEffect(() => {
    let current = true;
    setLoading(true);
    setError("");
    let pending = cache.get(key);
    if (!pending && api.read) {
      pending = api.read(item.id, index, refresh > 0);
      if (cache.size >= 8) cache.delete(cache.keys().next().value!);
      cache.set(key, pending);
    }
    (pending ?? Promise.reject())
      .then(
        (data) => {
          if (!current) return;
          setResult(data);
          setTranslated(new Map());
          setComplete(false);
          setChinese(false);
        },
        () => {
          if (cache.get(key) === pending) cache.delete(key);
          if (current) {
            setResult((old) => old ?? null);
            setError("暂时无法获取公开正文，当前保留已有预览。");
          }
        },
      )
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
      generation.current++;
    };
  }, [key, refresh]);

  async function translate() {
    if (!api.translate || !plan) return;
    setChinese(true);
    if (complete || progress) return;
    const request = ++generation.current;
    setError("");
    const parts = new Map<string, string>();
    try {
      for (let i = 0; i < plan.groups.length; i++) {
        const group = plan.groups[i];
        setProgress("翻译中 " + (i + 1) + "/" + plan.groups.length);
        const output = await api.translate(item.id, group);
        if (request !== generation.current) return;
        group.forEach((t, j) => parts.set(t, output[j]));
        const next = new Map<string, string>();
        for (const t of plan.texts) {
          if (parts.has(t)) next.set(t, parts.get(t)!);
          else if (t.length > 2400) {
            const chars = Array.from(t),
              fragments = [];
            for (let n = 0; n < chars.length; n += 2400) fragments.push(parts.get(chars.slice(n, n + 2400).join("")));
            if (fragments.every(Boolean)) next.set(t, fragments.join(""));
          }
        }
        setTranslated(next);
      }
      setComplete(true);
    } catch (e) {
      if (request === generation.current) setError("翻译未完成，未翻译的段落保留原文。" + String(e));
    } finally {
      if (request === generation.current) setProgress("");
    }
  }
  const texts = showChinese ? translated : undefined;
  function selected() {
    const s = window.getSelection();
    if (
      !s?.rangeCount ||
      s.isCollapsed ||
      !article.current?.contains(s.anchorNode) ||
      !article.current.contains(s.focusNode)
    )
      return select(undefined);
    const range = s.getRangeAt(0).cloneRange();
    const text = s.toString().trim();
    const start = range.startContainer.parentElement?.closest("p,li,h2,h3,h4,blockquote,pre");
    if (!text || !start) return select(undefined);
    const quoted = !!start.closest(".reading-quote");
    const author = (quoted ? result?.quote : result?.content)?.author;
    const rect = range.getBoundingClientRect();
    const label = showChinese ? "中文视图" : "原文";
    const n = Array.from(article.current.querySelectorAll("p,li,h2,h3,h4,blockquote,pre")).indexOf(start) + 1;
    const pick = {
      label: "“" + text + "”",
      text:
        [quoted ? "引用内容" : "正文", author, label, "第 " + n + " 段"].filter(Boolean).join(" · ") + "\n" + text,
      images: [],
      jump: () => {
        setChinese(showChinese);
        start.scrollIntoView({ block: "center" });
        if (range.toString().trim() === text) {
          const current = window.getSelection();
          current?.removeAllRanges();
          current?.addRange(range);
        }
      },
    };
    select({
      left: Math.max(60, Math.min(innerWidth - 60, rect.x + rect.width / 2)),
      top: Math.max(64, Math.min(innerHeight - 104, rect.top > 112 ? rect.top - 46 : rect.bottom + 6)),
      pick,
    });
  }
  function whole() {
    const parts = [result?.content, result?.quote].flatMap((a, i) =>
      a
        ? [
            [i ? "引用内容" : "正文", a.author, a.title].filter(Boolean).join(" · "),
            ...a.blocks.filter((b) => !["image", "missing", "tweet"].includes(b.kind)).map((b) => b.text),
            a.truncated ? "（仅含已收录部分）" : "",
          ]
        : [],
    );
    add({
      label: "整帖",
      images: [],
      text: [props.note, ...parts].filter(Boolean).join("\n") || item.info?.title || "仅有链接",
      jump: () => article.current?.scrollTo({ top: 0 }),
    });
  }
  async function submit() {
    if (!api.cite || !picks.length || sending) return;
    send(true);
    try {
      article.current?.querySelectorAll("video").forEach((v) => v.pause());
      let position = 0;
      const parts = picks.map((p) => {
        if (!p.images.length) return p.text;
        const first = position + 1;
        position += p.images.length;
        return "附件 " + first + (position === first ? "" : "–" + position) + " · " + p.text;
      });
      await api.cite(
        [item.links[index], ...parts].join("\n\n"),
        picks.flatMap((p) => p.images),
      );
      setPicks([]);
      notify("已加入对话草稿");
      if (!api.readerId) props.close();
    } catch (e) {
      notify(String(e));
    } finally {
      send(false);
    }
  }
  function leave() {
    return !picks.length || confirm("这会清空尚未加入对话的引用，继续吗？");
  }
  return (
    <>
      <header className="reading-links">
        <span className="reading-brand">
          LOOP <i>/</i> {source(item)}
        </span>
        {item.links.length > 1 && (
          <select
            className="reading-select"
            aria-label="切换链接"
            value={index}
            onChange={(e) => {
              if (leave()) props.switchLink(Number(e.target.value));
            }}
          >
            {item.links.map((url, i) => (
              <option key={url} value={i}>
                链接 {i + 1} · {url}
              </option>
            ))}
          </select>
        )}
        {!!plan?.groups.length && api.translate && (
          <div className="seg">
            <button className={!showChinese ? "on" : ""} onClick={() => setChinese(false)}>
              原文
            </button>
            <button
              className={showChinese ? "on" : ""}
              disabled={loading}
              title="将帖子文字发送给已配置的对话模型，按模型计费"
              onClick={translate}
            >
              {progress || (complete ? "中文" : showChinese && error ? "重试翻译" : "翻译成中文")}
            </button>
          </div>
        )}
        <button
          className="btn sm gh"
          disabled={loading || !!progress || sending}
          onClick={() => {
            if (leave()) {
              setPicks([]);
              cache.delete(key);
              setRefresh((n) => n + 1);
            }
          }}
        >
          {loading ? "读取中…" : "刷新"}
        </button>
        <button className="btn sm gh" title={item.links[index]} onClick={() => api.open(item.links[index])}>
          打开原帖 ↗
        </button>
        {props.children}
      </header>
      <article
        className="reading-text"
        aria-label="帖子内容"
        tabIndex={0}
        ref={article}
        onPointerUp={selected}
        onKeyUp={selected}
        onScroll={() => select(undefined)}
      >
        <div className="reading-sheet">
          {error && (
            <div className="reading-error" role="alert">
              {error}
            </div>
          )}
          {result?.videoHint && (
            <small>
              {refresh
                ? "未获取到可播放的视频，可选择本地视频。"
                : "预览中只有视频封面，点「刷新」尝试获取公开视频。"}
            </small>
          )}
          {local && (
            <Clip
              key={local.src}
              src={local.src}
              name={"本地视频 · " + local.file.name}
              add={add}
              close={() => setLocal(undefined)}
              initial={local.initial}
              restore={(segment) => loadFile(local.file, segment)}
            />
          )}
          {result ? (
            <>
              {!result.total && !index && item.cover && <Photo page={page} alt="封面" fallback={item.cover} />}
              <Article key={refresh} article={result.content} page={page} translations={texts} />
              {result.quote && (
                <section key={"quote" + refresh} className="reading-quote">
                  <div className="reading-label">引用内容</div>
                  <Article article={result.quote} page={page} translations={texts} />
                </section>
              )}
            </>
          ) : (
            <>
              {!index && item.info?.title && <p>{item.info.title}</p>}
              {!index && item.cover && <Photo page={page} alt="封面" fallback={item.cover} />}
              {loading && <small role="status">正在读取公开内容…</small>}
            </>
          )}
        </div>
      </article>
      {selection && (
        <button
          className="reading-selection"
          style={{ left: selection.left, top: selection.top }}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => add(selection.pick)}
        >
          ＋ 引用选文
        </button>
      )}
      <footer className="reading-tray">
        {notice && (
          <span className="reading-notice" role="status">
            {notice}
          </span>
        )}
        <div className="reading-picks">
          {!picks.length && <span>划选文字，或在图片上点「引用图片」</span>}
          {picks.map((p, i) => (
            <div key={i} className="reading-chip">
              <button title={p.text} onClick={p.jump}>
                {!!p.images.length && <img src={p.images[p.images.length === 3 ? 1 : 0]} alt="" />}
                <span>{p.label}</span>
              </button>
              <button
                aria-label={"移除引用 " + (i + 1)}
                disabled={sending}
                onClick={() => {
                  setPicks(picks.filter((x) => x !== p));
                  notify("");
                }}
              >
                ×
              </button>
            </div>
          ))}
        </div>
        <label className="btn gh sm">
          本地视频
          <input
            hidden
            type="file"
            accept="video/*"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) loadFile(file);
            }}
          />
        </label>
        <button
          className="btn sm"
          disabled={loading || sending}
          onClick={whole}
          title="引用已收录的原文与想法，配图可单独选择"
        >
          引用整帖
        </button>
        <button className="btn pri sm" disabled={!picks.length || sending} onClick={submit}>
          {sending ? "准备中…" : "加入对话" + (picks.length ? " · " + picks.length : "")}
        </button>
      </footer>
    </>
  );
}

export function Reader(props: Props) {
  const [index, setIndex] = useState(0);
  return <ReadingPage key={index} {...props} index={index} switchLink={setIndex} />;
}
