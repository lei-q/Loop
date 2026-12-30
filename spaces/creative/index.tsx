import { useViewState } from "../sdk";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Idea, SpaceProps } from "../sdk";
import { Poster, source, sourceInfo, project, categories } from "./Poster";
import { Reader, type ReadingCache } from "./Reader";
import { useVideos } from "./Videos";
import "./style.css";

const paths = {
  heart: "M12 21 3.8 13C-2 6.8 6 0 12 6.5 18 0 26 6.8 20.2 13Z",
  search: "M17 17 21 21M19 10.5a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z",
  link: "M10 14a5 5 0 0 0 7 0l4-4a5 5 0 0 0-7-7l-2 2M14 10a5 5 0 0 0-7 0l-4 4a5 5 0 0 0 7 7l2-2",
  check: "M5 12 10 17 20 7",
  close: "M5 5 19 19M19 5 5 19",
  plus: "M12 4V20M4 12H20",
  chat: "M3 6Q3 3 6 3H18Q21 3 21 6V15Q21 18 18 18H10L4 21V18Q3 17 3 15ZM8 9H16M8 13H13",
};
function Icon({ name, fill = false }: { name: keyof typeof paths; fill?: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="17"
      height="17"
      stroke="currentColor"
      fill={fill ? "currentColor" : "none"}
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d={paths[name]} />
    </svg>
  );
}

// Simple Icons, CC0 (@iconify-json/simple-icons 1.2.107).
function GitHubMark() {
  return (
    <svg viewBox="0 0 24 24" role="img" aria-label="GitHub" width="18" height="18">
      <title>GitHub</title>
      <path
        fill="currentColor"
        d="M12 .297c-6.63 0-12 5.373-12 12c0 5.303 3.438 9.8 8.205 11.385c.6.113.82-.258.82-.577c0-.285-.01-1.04-.015-2.04c-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729c1.205.084 1.838 1.236 1.838 1.236c1.07 1.835 2.809 1.305 3.495.998c.108-.776.417-1.305.76-1.605c-2.665-.3-5.466-1.332-5.466-5.93c0-1.31.465-2.38 1.235-3.22c-.135-.303-.54-1.523.105-3.176c0 0 1.005-.322 3.3 1.23c.96-.267 1.98-.399 3-.405c1.02.006 2.04.138 3 .405c2.28-1.552 3.285-1.23 3.285-1.23c.645 1.653.24 2.873.12 3.176c.765.84 1.23 1.91 1.23 3.22c0 4.61-2.805 5.625-5.475 5.92c.42.36.81 1.096.81 2.22c0 1.606-.015 2.896-.015 3.286c0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12"
      />
    </svg>
  );
}

function PlatformFilter({
  items,
  value,
  choose,
  icon,
}: {
  items: Idea[];
  value: string;
  choose: (value: string) => void;
  icon: NonNullable<SpaceProps["creative"]>["platformIcon"];
}) {
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [open, toggle] = useState(false);
  const logos = new Map(items.map(sourceInfo).map(([name, id]) => [name, id] as const));
  const options = ["", ...new Set(items.flatMap(categories))];
  function logo(label: string) {
    const platform = logos.get(label);
    const src = platform && icon?.(platform);
    if (src) return <img src={src} alt={label} width={22} height={22} />;
    if (label === "GitHub" || label === "GitHub 项目")
      return (
        <>
          <GitHubMark />
          {label === "GitHub 项目" && (
            <svg className="idea-repo-mark" width="12" height="12" viewBox="0 0 12 12" aria-hidden>
              <path fill="currentColor" d="M1 2h4l1 1h5v7H1z" />
            </svg>
          )}
        </>
      );
    const path = !label
      ? "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z"
      : label === "Behance"
        ? "M2 5h5a3 3 0 0 1 0 6H2V5zm0 6h6a4 4 0 0 1 0 8H2zM16 5h5M22 16q-1 3-4 3c-6 0-6-10 0-10q4 0 4 5h-8"
        : label === "skills.sh"
          ? "M3 5h18v14H3zM6 9l3 3-3 3m5 0h6"
          : label === "ClawHub"
            ? "M8 11c-5 0-6-4-4-7l2 3 4-2-2 6m8 0c5 0 6-4 4-7l-2 3-4-2 2 6M8 11q4-3 8 0l-1 8-3 2-3-2zM4 14l5 2m6 0 5-2"
            : label === "随手记"
              ? "M4 20l4-1L21 6l-3-3L5 16zM15 6l3 3"
              : label === "Skills"
                ? "M10 3Q10 10 3 11Q10 12 10 21Q11 12 19 11Q11 10 10 3M18 2v6M15 5h6"
                : "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M2 12h20M12 2q-9 10 0 20q9-10 0-20";
    return (
      <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden>
        <path d={path} />
      </svg>
    );
  }
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) toggle(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    root.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus({ preventScroll: true });
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);
  function close() {
    toggle(false);
    trigger.current?.focus({ preventScroll: true });
  }
  return (
    <div
      ref={root}
      className="idea-platform"
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
        const delta: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, ArrowUp: -4, ArrowDown: 4 };
        if (!(e.key in delta)) return;
        e.preventDefault();
        if (!open) return toggle(true);
        const buttons = Array.from(root.current!.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'));
        buttons[
          Math.min(
            buttons.length - 1,
            Math.max(0, buttons.indexOf(document.activeElement as HTMLButtonElement) + delta[e.key]),
          )
        ]?.focus();
      }}
    >
      <button
        ref={trigger}
        className="btn"
        aria-label={"来源平台 · " + (value || "全部平台")}
        title={value || "全部平台"}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={!items.length}
        onClick={() => toggle(!open)}
      >
        {logo(value)}
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden>
          <path d="M2 4l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      </button>
      {open && (
        <div className="dd-pop" role="menu" aria-label="来源平台">
          {options.map((s) => (
            <button
              key={s}
              role="menuitemradio"
              aria-label={s || "全部平台"}
              title={s || "全部平台"}
              aria-checked={value === s}
              onClick={() => {
                choose(s);
                close();
              }}
            >
              {logo(s)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function Pin({
  discussed, video,
  item,
  platformIcon,
  selected,
  select,
  detail,
  like,
}: {
  discussed?:number;
  video?: string;
  item: Idea;
  platformIcon: NonNullable<SpaceProps["creative"]>["platformIcon"];
  selected: boolean;
  select: () => void;
  detail: () => void;
  like: () => void;
}) {
  const [label, platform] = sourceInfo(item);
  const logo = platform && platformIcon?.(platform);
  const { repo, skill } = project(item);
  const title = item.info?.title || repo;
  return (
    <article
      data-row={item.id}
      tabIndex={-1}
      className={"idea-card" + (item.cover ? "" : " text-only") + (selected ? " chosen" : "")}
    >
      <button className="idea-detail" onClick={detail}>
        <Poster item={item} />
        <span className="idea-copy">
          {(repo || skill) && (
            <span className="idea-tags">
              {skill && <span>Skill</span>}
              {repo && <span>GitHub 项目</span>}
            </span>
          )}
          <strong>{item.note || title || item.links[0]}</strong>
          {repo && repo !== (item.note || title) ? (
            <small>{repo}</small>
          ) : (
            item.note && (title || !item.cover) && item.links.length > 0 && <small>{title || item.links[0]}</small>
          )}
          {!!discussed && <small>本次会话 · 已关联 {discussed} 个话题</small>}
          {video && <small className="video-caption">{video}</small>}
          {item.pendingCover && <small>正在读取原帖封面…</small>}
          <span className="idea-meta">
            {label === "GitHub" ? (
              <GitHubMark />
            ) : logo ? (
              <img src={logo} alt={label} title={label} />
            ) : (
              <b>{label}</b>
            )}
            {new Date(item.createdAt).toLocaleDateString("zh-CN", { month: "short", day: "numeric" })}
            {item.feishu && <span>飞书</span>}
          </span>
        </span>
      </button>
      <button className="idea-pick" aria-pressed={selected} aria-label="选择创意" onClick={select}>
        {selected && <Icon name="check" />}
      </button>
      <button
        className="idea-like"
        title={item.favorite ? "取消精选" : "加入精选"}
        aria-pressed={item.favorite}
        onClick={like}
      >
        <Icon name="heart" fill={item.favorite} />
      </button>
    </article>
  );
}

async function cover(file: File) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 720 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext("2d")!;
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const data = canvas.toDataURL("image/jpeg", 0.78);
  return data.length <= 300000 ? data : canvas.toDataURL("image/jpeg", 0.5);
}

export default function Creative({ creative: api, revision, toast, tab }: SpaceProps) {
  if (!api) throw Error("当前宿主不支持创意收录");
  const [items, setItems] = useState<Idea[]>([]);
  const [ready, setReady] = useState(false);
  const [readerRetry, setReaderRetry] = useState(0);
  const [query, setQuery] = useViewState("query", "");
  const [sourceFilter, setSource] = useViewState("platform", "");
  const [favorite, setFavorite] = useViewState("favorite", tab === "favorites");
  const [startNew, setStartNew] = useViewState("startNew", tab === "new");
  const [selected, setSelected] = useViewState<number[]>("picked", []);
  const [edit, setEdit] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [notes, setNotes] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const wall = useRef<HTMLDivElement>(null);
  const cache = useRef<ReadingCache>(new Map());
  const editing = items.find((i) => i.id === edit);
  const chosen = selected.flatMap((id) => items.filter((i) => i.id === id));
  const videos = useVideos(api, revision, () => {
    if (edit === 0 && !draft.trim()) dialog.current?.close();
    void api.items("list").then(setItems).catch(e=>setError(String(e)));
  });
  const show = items.filter(
    (i) =>
      (!favorite || i.favorite) &&
      (!sourceFilter || categories(i).includes(sourceFilter)) &&
      [...categories(i), i.info?.title, i.info?.repository, i.note, ...i.links]
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  useLayoutEffect(() => {
    if (!wall.current) return;
    const cards = Array.from(wall.current.querySelectorAll<HTMLElement>(".idea-card"));
    if (!cards.length) return;
    // Measure before writing so the first paint already has the correct row spans.
    const layout = () => {
      const spans = cards.map(card => "span " + Math.ceil((card.offsetHeight + 18) / 4));
      cards.forEach((card, i) => {
        if (card.style.gridRowEnd !== spans[i]) card.style.gridRowEnd = spans[i];
      });
    };
    layout();
    // Adding a scrollbar can resize every card. Keep writes out of observer delivery.
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(layout);
    });
    cards.forEach(card => observer.observe(card));
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [items, favorite, sourceFilter, query, api.readerId, videos.jobs]);
  const request = useRef(0);
  useEffect(() => {
    const n = ++request.current;
    api
      .items("list", api.readerId)
      .then((rows) => {
        if (n === request.current) {
          setItems(rows);
          setSource(current=>current && !rows.some(i=>categories(i).includes(current))?"":current);
          setSelected((ids) => ids.filter((id) => rows.some((row) => row.id === id)));
          setReady(true);
          if (api.readerId) {
            const item = rows.find((i) => i.id === api.readerId);
            if (!item?.links.length) {
              setError(item ? "这条创意已没有可读链接" : "这条创意已移除");
              return;
            }
            open(item);
          }
          setError("");
        }
      })
      .catch((e) => {
        if (n === request.current) setError(String(e));
      });
    return () => {
      ++request.current;
    };
  }, [revision, readerRetry]);
  const reset = () => {
    setQuery("");
    setFavorite(false);
    setSource("");
  };
  const open = async (item?: Idea) => {
    if (!api.readerId && item?.links.length && (await api.openReader?.(item.id))) return;
    setNotes(false);
    setDraft(item?.note ?? "");
    setEdit(item?.id ?? 0);
    dialog.current?.style.removeProperty("--reader-width");
    dialog.current?.style.removeProperty("--reader-height");
    dialog.current?.showModal();
    if (dialog.current) dialog.current.scrollTop = 0;
  };
  useEffect(() => {
    if (startNew && !api.readerId) {
      setStartNew(false);
      void open();
    }
  }, [startNew]);
  async function act(
    action: Parameters<NonNullable<SpaceProps["creative"]>["items"]>[0],
    id?: number,
    value?: string,
  ) {
    if (busy) return;
    setBusy(true);
    try {
      const rows = await api!.items(action, id, value);
      if (id && ["cover", "retry", "remove"].includes(action)) {
        for (const key of cache.current.keys()) if (key.startsWith(id + "|")) cache.current.delete(key);
      }
      ++request.current;
      setItems(rows);
      setError("");
      setReady(true);
      if (action === "add") reset();
      if (action === "remove") {
        videos.reload();
        setSelected((old) => old.filter((n) => n !== id));
        if (!rows.some((i) => categories(i).includes(sourceFilter))) setSource("");
      }
      if (action === "note" && editing?.links.length) setNotes(false);
      else if (!["cover", "favorite", "retry"].includes(action)) dialog.current?.close();
    } catch (e) {
      setError(String(e));
      toast(String(e), true);
    } finally {
      setBusy(false);
    }
  }
  const reading = !!editing?.links.length;
  const close = () => dialog.current?.close();
  return (
    <div className="page space-layout ideas">
      {api.readerId ? (
        !reading && <div className="reader-state">
          {api.readerBar?.(<span className="reading-brand">创意阅读</span>)}
          <p role={error ? "alert" : "status"}>{error || "正在打开创意…"}
            {error && <button className="btn sm" onClick={() => { setError(""); setReaderRetry(n => n + 1); }}>重试</button>}
          </p>
        </div>
      ) : (
        <>
          <header className="space-header idea-tools">
            <div className="space-heading"><h1>创意橱窗</h1></div>
            <nav className="space-nav" aria-label="创意筛选">
              <button className={!favorite ? "on" : ""} aria-pressed={!favorite} onClick={() => setFavorite(false)}>
                全部 <span className="space-count">{ready ? items.length : "—"}</span>
              </button>
              <button className={favorite ? "on" : ""} aria-pressed={favorite} onClick={() => setFavorite(true)}>
                精选 <span className="space-count">{ready ? items.filter((i) => i.favorite).length : "—"}</span>
              </button>
            </nav>
            <div className="space-extras">
              <PlatformFilter items={items} value={sourceFilter} choose={setSource} icon={api.platformIcon}/>
              <label>
                <Icon name="search" />
                <input
                  type="search"
                  aria-label="搜索创意"
                  placeholder="搜索标题、项目或想法"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </label>
            </div>
            <div className="space-actions">
              <button className="btn" onClick={()=>videos.open()}>视频分析{videos.pending ? " · "+videos.pending : ""}</button>
              {!!api.received?.count && <button className="btn" onClick={api.received.open}>收到的素材 · {api.received.count}</button>}
              <button className="btn" onClick={api.settings}>
                <Icon name="link" />
                飞书收录
              </button>
              <button className="btn pri" onClick={() => open()}>
                <Icon name="plus" />
                收录创意
              </button>
            </div>
          </header>
          {error && <p role="alert">{error}</p>}
          {ready && <output className="idea-total">
            {sourceFilter || query.trim() || favorite ? "当前 "+show.length+" 篇 · " : ""}
            已收录 {items.length} 篇
          </output>}
          {ready && !items.length ? (
            <section className="idea-empty">
              <h2>把喜欢的帖子收进来</h2>
              <p>
                给飞书机器人发送链接，顺手写下打动你的地方。
                <br />
                也可以在这里粘贴链接或记下想法。
              </p>
              <button className="btn pri" onClick={api.settings}>
                配置飞书收录
              </button>
              <button className="btn gh" onClick={() => open()}>
                手动收录
              </button>
            </section>
          ) : ready && !show.length ? (
            <p>
              没有匹配的创意。{" "}
              <button className="btn sm" onClick={reset}>
                清除筛选
              </button>
            </p>
          ) : (
            <div className="idea-wall" ref={wall}>
              {show.map((i) => (
                <Pin
                  key={i.id}
                  item={i}
                  discussed={api.related?.(i).length}
                  video={videos.label(i.id)}
                  platformIcon={api.platformIcon}
                  selected={selected.includes(i.id)}
                  select={() =>
                    setSelected((old) => (old.includes(i.id) ? old.filter((n) => n !== i.id) : [...old, i.id]))
                  }
                  detail={() => open(i)}
                  like={() => act("favorite", i.id, String(!i.favorite))}
                />
              ))}
            </div>
          )}
          {!!chosen.length && (
            <div className="idea-selection">
              <button className="btn gh" onClick={() => setSelected([])}>
                <Icon name="close" />
                已选 {chosen.length} 条
              </button>
              <button className="btn" onClick={()=>videos.open(chosen)}>分析视频</button>
              <button className="btn pri" onClick={() => api.discuss(chosen)}>
                <Icon name="chat" />
                加入对话
              </button>
            </div>
          )}
        </>
      )}
      {videos.panel}
      <dialog
        ref={dialog}
        className={reading ? "idea-reading" + (api.readerId ? " native-reader" : "") : ""}
        onCancel={(e) => {
          if (e.target === e.currentTarget && notes) {
            e.preventDefault();
            setNotes(false);
          }
        }}
        onClose={(e) => {
          if (e.target === e.currentTarget) {
            setEdit(null);
            api.closeReader?.();
          }
        }}
        aria-label={editing ? "创意详情" : "收录创意"}
      >
        {reading ? (
          <Reader key={editing.id} item={editing} api={api} cache={cache.current} note={draft} close={close}>
            <button className="btn sm" onClick={()=>videos.open([editing])}>视频分析</button>
            <button className="btn sm gh" aria-expanded={notes} onClick={() => setNotes(!notes)}>
              想法与封面
            </button>
            {api.fullscreen && (
              <button className="btn sm gh" onClick={api.fullscreen} title="切换全屏">
                全屏
              </button>
            )}
            {!api.readerBar && <button className="btn gh" aria-label="关闭" onClick={close}>
              <Icon name="close" />
            </button>}
          </Reader>
        ) : (
          <header>
            <h2>{editing ? source(editing) : "收录创意"}</h2>
            <button className="btn gh" aria-label="关闭" onClick={() => dialog.current?.close()}>
              <Icon name="close" />
            </button>
          </header>
        )}
        <div className={reading ? "reading-notes" : ""} hidden={reading && !notes}>
          {reading && (
            <header>
              <h2>我的想法</h2>
              <button className="btn sm gh" onClick={() => setNotes(false)}>
                收起
              </button>
            </header>
          )}
          {editing && (
            <>
              {!reading && editing.cover ? (
                <div className="idea-preview">
                  <Poster item={editing} />
                </div>
              ) : null}
              <div className="idea-actions">
                <label className="btn sm">
                  {editing.cover ? "更换封面" : "上传封面"}
                  <input
                    hidden
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    onChange={async (e) => {
                      const f = e.target.files?.[0];
                      e.target.value = "";
                      if (f)
                        try {
                          await act("cover", editing.id, await cover(f));
                        } catch {
                          setError("无法读取图片");
                        }
                    }}
                  />
                </label>
                {editing.customCover ? (
                  <button className="btn sm gh" onClick={() => act("cover", editing.id, "")}>
                    移除自选封面
                  </button>
                ) : (
                  editing.links.length > 0 && (
                    <button
                      className="btn sm gh"
                      disabled={busy || editing.pendingCover}
                      onClick={() => act("retry", editing.id, "")}
                    >
                      {editing.pendingCover ? "读取中…" : "重新获取封面"}
                    </button>
                  )
                )}
                <small>
                  {editing.feishu ? "飞书收录" : "本机收录"} · {new Date(editing.createdAt).toLocaleDateString()}
                </small>
              </div>
              {editing.info?.repository && source(editing) !== "GitHub" && (
                <button
                  className="idea-url"
                  onClick={() => api.open("https://github.com/" + editing.info!.repository)}
                >
                  GitHub · {editing.info.repository} ↗
                </button>
              )}
            </>
          )}
          {editing && api.related?.(editing).map((link,i)=><button className="idea-url" key={i} onClick={()=>{close();link.open()}}>回到{link.title} ↗</button>)}
          {!reading && <div className="idea-actions">
            <button className="btn sm" onClick={()=>videos.open(editing ? [editing] : [])}>{editing ? videos.label(editing.id) ? "查看视频分析" : "关联视频" : "添加本地视频"}</button>
          </div>}
          <textarea
            aria-label={editing ? "我的想法" : "链接和描述"}
            placeholder={editing ? "哪一点值得借鉴？记录开场、镜头或读者的问题…" : "粘贴帖子链接，写下你觉得有趣的地方…"}
            rows={editing ? 2 : 5}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
          />
          {error && <p role="alert">{error}</p>}
          <div className="idea-actions">
            {editing && (
              <button
                className="btn gh"
                disabled={busy}
                onClick={() => {
                  if (confirm(videos.label(editing.id) ? "同时清除这条创意的视频缓存、逐字稿和标记？本地原件和已导出的片段不会删除。" : "从创意橱窗中移除这条内容？")) act("remove", editing.id, "");
                }}
              >
                移除
              </button>
            )}
            <div style={{ flex: 1 }} />
            {editing && !reading && (
              <button
                className="btn"
                onClick={() => {
                  dialog.current?.close();
                  api.discuss([{ ...editing, note: draft }]);
                }}
              >
                加入对话
              </button>
            )}
            <button
              className="btn pri"
              disabled={busy || (!draft.trim() && !editing?.links.length)}
              onClick={() => act(editing ? "note" : "add", editing?.id, draft)}
            >
              {editing ? "保存想法" : "确认收录"}
            </button>
          </div>
        </div>
      </dialog>
    </div>
  );
}
