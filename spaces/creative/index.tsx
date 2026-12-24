import { useViewState } from "../sdk";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Idea, SpaceProps } from "../sdk";
import { Poster, source, sourceInfo } from "./Poster";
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
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const card = ref.current!;
    const observer = new ResizeObserver(() => {
      card.style.gridRowEnd = "span " + Math.ceil((card.offsetHeight + 18) / 4);
    });
    observer.observe(card);
    return () => observer.disconnect();
  }, []);
  const [label, platform] = sourceInfo(item);
  const logo = platform && platformIcon?.(platform);
  return (
    <article data-row={item.id} tabIndex={-1} ref={ref} className={"idea-card" + (item.cover ? "" : " text-only") + (selected ? " chosen" : "")}>
      <button className="idea-detail" onClick={detail}>
        <Poster item={item} />
        <span className="idea-copy">
          <strong>{item.note || item.links[0]}</strong>
          {!item.cover && item.note && item.links.length > 0 && <small>{item.links[0]}</small>}
          {item.pendingCover && <small>正在读取原帖封面…</small>}
          <span className="idea-meta">
            {logo ? <img src={logo} alt={label} title={label} /> : <b>{label}</b>}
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

export default function Creative({ creative: api, revision, toast }: SpaceProps) {
  if (!api) throw Error("当前宿主不支持创意收录");
  const [items, setItems] = useState<Idea[]>([]);
  const [ready, setReady] = useState(false);
  const [query, setQuery] = useViewState("query","");
  const [sourceFilter, setSource] = useViewState("platform","");
  const [favorite, setFavorite] = useViewState("favorite",false);
  const [selected, setSelected] = useViewState<number[]>("picked",[]);
  const [edit, setEdit] = useState<number | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const editing = items.find((i) => i.id === edit);
  const chosen = selected.flatMap(id=>items.filter(i=>i.id===id));
  const sources = Array.from(new Set(items.map(source)));
  const show = items.filter(
    (i) =>
      (!favorite || i.favorite) &&
      (!sourceFilter || sourceFilter === source(i)) &&
      [source(i), i.note, ...i.links].join(" ").toLowerCase().includes(query.trim().toLowerCase()),
  );
  const request = useRef(0);
  useEffect(() => {
    const n = ++request.current;
    api
      .items("list")
      .then((rows) => {
        if (n === request.current) {
          setItems(rows);
          setSelected(ids=>ids.filter(id=>rows.some(row=>row.id===id)));
          setReady(true);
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
  const open = (item?: Idea) => {
    setDraft(item?.note ?? "");
    setEdit(item?.id ?? 0);
    dialog.current?.showModal();
  };
  async function act(
    action: Parameters<NonNullable<SpaceProps["creative"]>["items"]>[0],
    id?: number,
    value?: string,
  ) {
    if (busy) return;
    setBusy(true);
    try {
      const rows = await api!.items(action, id, value);
      ++request.current;
      setItems(rows);
      setError("");
      setReady(true);
      if (action === "add") reset();
      if (action === "remove") {
        setSelected((old) => old.filter((n) => n !== id));
        if (!rows.some((i) => source(i) === sourceFilter)) setSource("");
      }
      if (!["cover", "favorite", "retry"].includes(action)) dialog.current?.close();
    } catch (e) {
      setError(String(e));
      toast(String(e), true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="page ideas">
      <header>
        <h1 className="h1">创意橱窗</h1>
        <button className="btn" onClick={api.settings}>
          <Icon name="link" />
          飞书收录
        </button>
        <button className="btn pri" onClick={() => open()}>
          <Icon name="plus" />
          收录创意
        </button>
      </header>
      <div className="idea-tools">
        <div className="seg">
          <button className={!favorite ? "on" : ""} onClick={() => setFavorite(false)}>
            全部 {items.length}
          </button>
          <button className={favorite ? "on" : ""} onClick={() => setFavorite(true)}>
            精选 {items.filter((i) => i.favorite).length}
          </button>
        </div>
        <div style={{ flex: 1 }} />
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
            placeholder="搜索想法或链接"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
      </div>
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
        <div className="idea-wall">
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
      <dialog ref={dialog} onClose={() => setEdit(null)} aria-label={editing ? "创意详情" : "收录创意"}>
        <header>
          <h2>{editing ? source(editing) : "收录创意"}</h2>
          <button className="btn gh" aria-label="关闭" onClick={() => dialog.current?.close()}>
            <Icon name="close" />
          </button>
        </header>
        {editing && (
          <>
            {editing.cover ? (
              <div className="idea-preview">
                <Poster item={editing} />
              </div>
            ) : (
              editing.links.length > 0 && (
                <p className="idea-no-cover">
                  {editing.pendingCover
                    ? "正在读取原帖封面…"
                    : "暂时没读到公开封面。可以重新获取，或上传原帖截图。"}
                </p>
              )
            )}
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
            {editing.links.map((url) => (
              <button key={url} className="idea-url" onClick={() => api.open(url)}>
                {url} ↗
              </button>
            ))}
          </>
        )}
        <textarea
          aria-label="链接和描述"
          placeholder="粘贴帖子链接，写下你觉得有趣的地方…"
          rows={5}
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
          {editing && (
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
      </dialog>
    </div>
  );
}
