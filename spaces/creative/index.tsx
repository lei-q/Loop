import { useViewState } from "../sdk";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Idea, SpaceProps } from "../sdk";
import { Poster, source, sourceInfo, project, categories } from "./Poster";
import { Reader, type ReadingCache } from "./Reader";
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

function Pin({
  item,
  platformIcon,
  selected,
  select,
  detail,
  like,
}: {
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
  const sources = Array.from(new Set(items.flatMap(categories)));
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
  }, [items, favorite, sourceFilter, query, api.readerId]);
  const request = useRef(0);
  useEffect(() => {
    const n = ++request.current;
    api
      .items("list", api.readerId)
      .then((rows) => {
        if (n === request.current) {
          setItems(rows);
          setSelected((ids) => ids.filter((id) => rows.some((row) => row.id === id)));
          setReady(true);
          if (api.readerId) {
            const item = rows.find((i) => i.id === api.readerId);
            if (!item) {
              setError("这条创意已移除");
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
  }, [revision]);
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
        <p>{error || "正在打开创意…"}</p>
      ) : (
        <>
          <header className="space-header idea-tools">
            <div className="space-heading"><h1>创意橱窗</h1></div>
            <nav className="space-nav" aria-label="创意筛选">
              <button className={!favorite ? "on" : ""} aria-pressed={!favorite} onClick={() => setFavorite(false)}>
                全部 <span className="space-count">{items.length}</span>
              </button>
              <button className={favorite ? "on" : ""} aria-pressed={favorite} onClick={() => setFavorite(true)}>
                精选 <span className="space-count">{items.filter((i) => i.favorite).length}</span>
              </button>
            </nav>
            <div className="space-extras">
              <select aria-label="来源平台" value={sourceFilter} onChange={(e) => setSource(e.target.value)}>
                <option value="">全部平台</option>
                {sources.map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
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
              <button className="btn pri" onClick={() => api.discuss(chosen)}>
                <Icon name="chat" />
                加入对话
              </button>
            </div>
          )}
        </>
      )}
      <dialog
        ref={dialog}
        className={reading ? "idea-reading" : ""}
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
            <button className="btn sm gh" aria-expanded={notes} onClick={() => setNotes(!notes)}>
              想法与封面
            </button>
            {api.fullscreen && (
              <button className="btn sm gh" onClick={api.fullscreen} title="切换全屏">
                全屏
              </button>
            )}
            <button className="btn gh" aria-label="关闭" onClick={close}>
              <Icon name="close" />
            </button>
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
          <textarea
            aria-label={editing ? "我的想法" : "链接和描述"}
            placeholder={editing ? "写下你觉得有趣的地方…" : "粘贴帖子链接，写下你觉得有趣的地方…"}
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
                  if (confirm("从创意橱窗中移除这条内容？")) act("remove", editing.id, "");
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
