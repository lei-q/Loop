import { useEffect, useRef, useState } from "react";
import type { Idea, SpaceProps } from "../sdk";
import { frame, timeLabel } from "./Clip";
import "./videos.css";

type Api = NonNullable<SpaceProps["creative"]>;
type Job = {
  id: number;
  idea: number;
  name: string;
  state: "queued" | "running" | "done" | "failed" | "cancelled";
  progress: number;
  error: string;
  count: number;
  web: boolean;
  link?: string;
  partial?: boolean;
  capture?: {
    phase: "checking" | "verify" | "starting" | "recording" | "saving";
    elapsed: number;
    limit: number;
    audible: boolean;
  };
  auto?: boolean;
  ai?: string;
  aiError?: string;
};
type Queue = { jobs: Job[]; ready: boolean; setup: string };
type Cue = { start: number; end: number; text: string };
type Mark = { start: number; end: number; note: string };
type Detail = {
  path?: string;
  post?: string;
  qr?: string;
  link?: string;
  marks: Mark[];
  analysis: string;
  source: string;
  duration: number;
  cues: Cue[];
  captions: Cue[];
  shots: number[];
};
const stateName = (j: Job) =>
  j.capture
    ? j.capture.phase === "checking"
      ? "正在本机核对原帖"
      : j.capture.phase === "verify"
        ? "未匹配到原帖标题，尚未录制"
        : j.capture.phase === "starting"
          ? "正在连接手机"
          : j.capture.phase === "saving"
            ? "正在合并音画"
            : "录制中 · " + j.capture.elapsed + " / " + j.capture.limit + " 秒"
    : j.state === "done" && j.partial && !pending(j)
      ? j.ai === "done"
        ? "仅文案 · 已分析"
        : "仅文案"
      : j.state === "running" && j.web && !j.progress
        ? "正在解析链接"
        : j.state === "running"
          ? (j.progress >= 60
              ? "识别画面"
              : j.progress
                ? "转写中"
                : "读取视频") +
            " " +
            j.progress +
            "%"
          : {
              queued: "排队中",
              failed: "识别失败",
              cancelled: "已取消",
              done:
                j.ai === "running"
                  ? "分析中"
                  : j.ai === "queued"
                    ? "等待分析"
                    : j.ai === "failed"
                      ? "分析失败"
                      : j.ai === "done"
                        ? "已分析"
                        : "已识别",
            }[j.state];
const pending = (j: Job) =>
  !!j.capture ||
  ["running", "queued"].includes(j.state) ||
  ["running", "queued"].includes(j.ai || "");

export function useVideos(api: Api, revision: number, refresh: () => void) {
  const [auto, setAuto] = useState(false);
  const [paste, setPaste] = useState("");
  const [receipt, setReceipt] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [queue, update] = useState<Queue>({
    jobs: [],
    ready: false,
    setup: "",
  });
  const [scope, show] = useState<Idea[] | null>(null);
  const [id, select] = useState<number>();
  const [error, fail] = useState("");
  const [busy, lock] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const call = api.video!;
  const latest = useRef(0);
  const { jobs, ready, setup } = queue;
  const active = jobs.filter(pending);
  const waiting = setup && !setup.startsWith("安装失败");
  const reload = async () => {
    const n = ++latest.current;
    try {
      const q = await call<Queue>({ action: "list" });
      if (n === latest.current && q?.jobs) {
        update(q);
        setLoaded(true);
      }
    } catch (e) {
      if (n === latest.current) fail(String(e));
    }
  };
  useEffect(() => {
    void reload();
  }, [revision, scope]);
  useEffect(() => {
    const onFocus = () => void reload();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  useEffect(() => {
    if (!scope && !active.length && !waiting) return;
    const timer = setInterval(reload, active.length || waiting ? 1200 : 4000);
    return () => clearInterval(timer);
  }, [!!scope, active.length, !!waiting]);
  const run = async (action: string, args: Record<string, unknown> = {}) => {
    const fromLink = action === "paste" || action === "links";
    if (
      fromLink &&
      auto &&
      !confirm(
        "仅对本批新加入的视频，识别完成后将逐字稿和画面文字发送给已配置的对话模型，按模型用量计费。仅文案的帖子会跳过。继续？",
      )
    )
      return;
    if (fromLink) args = { ...args, auto };
    fail("");
    lock(true);
    setReceipt("");
    try {
      const next = await call<Queue | null>({ action, ...args });
      if (next) {
        ++latest.current;
        update(next);
        if (fromLink) setAuto(false);
        if (action === "paste") {
          setPaste("");
          const count = next.jobs.filter(
            (j) => !jobs.some((old) => old.id === j.id),
          ).length;
          setReceipt(
            count
              ? "已加入 " + count + " 条，重复链接沿用已有任务"
              : "链接已在队列中，可查看结果或重试",
          );
        }
        if ((action === "pick" || action === "paste") && !api.readerId)
          refresh();
      }
    } catch (e) {
      fail(String(e));
    } finally {
      lock(false);
    }
  };
  const list = scope?.length
    ? jobs.filter((j) => scope.some((i) => i.id === j.idea))
    : jobs;
  const recording = list.find((j) => j.capture);
  const closeDesk = () => {
    if (recording) {
      select(recording.id);
      fail("请先结束或放弃录制，再关闭窗口。");
      return;
    }
    dialog.current?.close();
  };
  const selected = list.find((j) => j.id === id && j.state === "done");
  const links =
    scope?.filter((i) =>
      i.links.some(
        (link) => !jobs.some((j) => j.idea === i.id && j.link === link),
      ),
    ) || [];
  const done = list.filter(
    (j) => j.state === "done" && !pending(j) && j.ai !== "done",
  );
  const open = (items: Idea[] = []) => {
    fail("");
    setReceipt("");
    setAuto(false);
    show(items);
    const saved = jobs.filter(
      (j) => items.some((i) => i.id === j.idea) && j.state === "done",
    );
    select(items.length === 1 && saved.length === 1 ? saved[0].id : undefined);
    dialog.current?.showModal();
  };
  const ai = (ids: number[]) => {
    if (
      !ids.length ||
      !confirm(
        "将 " +
          ids.length +
          " 条内容的已识别文字（逐字稿、画面文字或公开文案）发送给已配置的对话模型，按模型用量计费。继续分析？",
      )
    )
      return;
    void run("analyze", { ids });
  };
  return {
    jobs,
    pending: active.length,
    reload,
    open,
    label: (idea: number) => {
      const rows = jobs.filter((j) => j.idea === idea);
      return rows.length
        ? "视频 · " +
            (rows.length === 1
              ? stateName(rows[0]) +
                (rows[0].count ? " · " + rows[0].count + " 个标记" : "")
              : rows.length + " 条")
        : "";
    },
    panel: (
      <dialog
        className="video-desk"
        aria-label="视频分析"
        ref={dialog}
        onCancel={(e) => {
          if (recording && !selected) {
            e.preventDefault();
            closeDesk();
          } else if (selected) {
            e.preventDefault();
            select(undefined);
            fail("");
          }
        }}
        onClose={() => {
          show(null);
          select(undefined);
          fail("");
        }}
      >
        {scope && (
          <>
            <header>
              {selected && (
                <button
                  className="btn sm"
                  onClick={() => {
                    select(undefined);
                    fail("");
                  }}
                >
                  返回队列
                </button>
              )}
              <h2 title={selected?.name}>{selected?.name || "视频分析"}</h2>
              {!selected && scope.length > 0 && !api.readerId && (
                <button className="btn gh sm" onClick={() => show([])}>
                  全部任务
                </button>
              )}
              <button
                className="btn gh sm"
                onClick={closeDesk}
                aria-label="关闭视频分析"
              >
                关闭
              </button>
            </header>
            {error && <p role="alert">{error}</p>}
            {selected ? (
              <Review
                key={selected.id}
                run={run}
                job={selected}
                api={api}
                refresh={reload}
                analyze={() => ai([selected.id])}
                busy={busy}
                attach={async () => {
                  await run("pick", { idea: selected.idea });
                  select(undefined);
                }}
              />
            ) : (
              <div className="video-queue">
                {!loaded && !error && <p role="status">正在读取队列…</p>}
                {loaded && !ready && (
                  <section className="video-setup">
                    <strong>{setup || "首次使用需准备本机识别"}</strong>
                    <p>
                      需要 Python
                      3.10–3.13。下载组件和语音模型后在本机识别。动态帖子会使用独立的
                      Edge 或 Chrome 窗口，分离音轨或分段视频还需 FFmpeg。
                    </p>
                    {!waiting && (
                      <button
                        disabled={busy}
                        className="btn pri"
                        onClick={() => run("install")}
                      >
                        {setup ? "重新安装" : "下载识别组件"}
                      </button>
                    )}
                  </section>
                )}
                {((!scope.length && !api.readerId) || !!links.length) && (
                  <label className="video-auto">
                    <input
                      type="checkbox"
                      checked={auto}
                      disabled={busy}
                      onChange={(e) => setAuto(e.target.checked)}
                    />
                    本批新视频识别后自动 AI 分析 <small>按模型用量计费</small>
                  </label>
                )}
                {!scope.length && !api.readerId && (
                  <section className="video-paste">
                    <textarea
                      aria-label="视频链接或分享文字"
                      rows={2}
                      placeholder="粘贴帖子、视频链接或分享文字，可一次添加多条"
                      value={paste}
                      disabled={busy}
                      onChange={(e) => {
                        setPaste(e.target.value);
                        setReceipt("");
                      }}
                    />
                    <div className="video-actions">
                      <button
                        className="btn pri"
                        disabled={busy || !paste.trim()}
                        onClick={() => run("paste", { text: paste })}
                      >
                        收录并识别
                      </button>
                      <small>
                        每批最多 20 条 · 仅获取公开视频，每条最多 1 GB
                      </small>
                    </div>
                    {receipt && <p role="status">{receipt}</p>}
                  </section>
                )}
                <div className="video-actions">
                  {!!links.length && (
                    <button
                      className="btn pri"
                      disabled={busy}
                      onClick={() =>
                        run("links", { ideas: links.map((i) => i.id) })
                      }
                    >
                      识别已收录链接 ·{" "}
                      {links.reduce((n, i) => n + i.links.length, 0)}
                    </button>
                  )}
                  {scope.length <= 1 && (
                    <button
                      className={
                        "btn " + (scope.length && !links.length ? "pri" : "")
                      }
                      disabled={busy}
                      onClick={() => run("pick", { idea: scope[0]?.id })}
                    >
                      {scope.length ? "关联本地视频" : "添加本地视频"}
                    </button>
                  )}
                  {done.length > 0 && (
                    <button
                      className="btn"
                      disabled={busy}
                      onClick={() => ai(done.map((j) => j.id))}
                    >
                      批量 AI 分析 · {done.length}
                    </button>
                  )}
                </div>
                {loaded && !list.length && (
                  <p className="video-muted">
                    {links.length
                      ? "仅下载公开可读的视频，每条最多 1 GB。受限内容可关联本地文件。"
                      : "一次可选多个视频。原件留在原位置，关闭窗口后继续识别。"}
                  </p>
                )}
                {!!list.length && (
                  <div className="video-counts">
                    <strong>
                      已识别视频{" "}
                      {
                        list.filter((j) => j.state === "done" && !j.partial)
                          .length
                      }{" "}
                      / {list.length}
                      {list.some((j) => j.partial && j.state === "done") &&
                        " · 仅文案 " +
                          list.filter((j) => j.partial && j.state === "done")
                            .length}
                    </strong>
                    <span>
                      {list.filter(pending).length} 项待完成 · 同时识别 2 条
                    </span>
                  </div>
                )}
                {list.map((j) => (
                  <section key={j.id} className="video-job">
                    <div>
                      <strong title={j.name}>{j.name}</strong>
                      <small>
                        {stateName(j)}
                        {j.auto && " · 识别后自动分析"}
                        {j.count ? " · " + j.count + " 个标记" : ""}
                      </small>
                      {j.state === "running" && (
                        <progress value={j.progress || undefined} max={100} />
                      )}
                      {(j.error || j.aiError) && (
                        <span role="alert">{j.error || j.aiError}</span>
                      )}
                    </div>
                    {j.link && (
                      <button
                        className="btn sm gh"
                        onClick={() => api.open(j.link!)}
                      >
                        原帖
                      </button>
                    )}
                    {j.state === "done" && (
                      <button className="btn sm" onClick={() => select(j.id)}>
                        {j.capture
                          ? "查看录制"
                          : j.partial
                            ? "从手机识别"
                            : "查看结果"}
                      </button>
                    )}
                    {pending(j) && (
                      <button
                        className="btn sm"
                        disabled={busy}
                        onClick={() => run("cancel", { id: j.id })}
                      >
                        {j.capture ? "放弃录制" : "取消"}
                      </button>
                    )}
                    {(["failed", "cancelled"].includes(j.state) ||
                      (j.partial && !pending(j))) && (
                      <>
                        <button
                          className="btn sm"
                          disabled={busy}
                          onClick={() => run("retry", { id: j.id })}
                        >
                          重试
                        </button>
                        <button
                          className="btn sm gh"
                          disabled={busy}
                          onClick={() => run("pick", { idea: j.idea })}
                        >
                          关联文件
                        </button>
                      </>
                    )}
                  </section>
                ))}
              </div>
            )}
          </>
        )}
      </dialog>
    ),
  };
}

type RunVideo = (
  action: string,
  args?: Record<string, unknown>,
) => Promise<void>;
type Handset = { model: string; serial: string };

function PhoneImport({
  api,
  job,
  data,
  run,
  busy,
}: {
  api: Api;
  job: Job;
  data: Detail;
  run: RunVideo;
  busy: boolean;
}) {
  const [devices, setDevices] = useState<Handset[]>([]);
  const [phone, selectPhone] = useState("");
  const [limit, setLimit] = useState(180);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const current = job.capture;
  const list = async () => {
    setLoading(true);
    setError("");
    try {
      const next = await api.video!<Handset[]>({ action: "phones" });
      setDevices(next);
      selectPhone((p) =>
        next.some((d) => d.serial === p)
          ? p
          : next.length === 1
            ? next[0].serial
            : "",
      );
      if (!next.length) setError("请先连接 Android 11 或以上的手机，再刷新。");
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => {
    if (!current && !devices.length) void list();
  }, [job.id, !!current]);
  const go = () => {
    const device = devices.find((d) => d.serial === phone);
    if (
      device &&
      confirm(
        "已在 " +
          device.model +
          " 打开这条视频号原帖？将先在本机核对屏幕文字，再录制整个屏幕及播放声音，最长 " +
          limit +
          " 秒。请暂停其他声音，避免显示通知或切换视频。结束后在本机识别。",
      )
    ) {
      void run("capture", { id: job.id, serial: phone, seconds: limit });
    }
  };
  return (
    <section className="video-phone">
      {data.qr && !current && (
        <img src={data.qr} alt="微信扫码打开视频号原帖" />
      )}
      <div>
        {current ? (
          <>
            <strong role="status">{stateName(job)}</strong>
            {current.phase === "recording" && (
              <>
                <p>
                  现在请在手机播放原帖 ·{" "}
                  {current.audible ? "已收到声音" : "等待声音"}
                </p>
                <progress value={current.elapsed} max={current.limit} />
              </>
            )}
            {current.phase === "verify" && (
              <p>请对照手机画面和下方文案。确认是同一条视频后再继续。</p>
            )}
            <div className="video-actions">
              {current.phase === "verify" ? (
                <button
                  className="btn pri sm"
                  disabled={busy}
                  onClick={() => run("confirmCapture", { id: job.id })}
                >
                  确认是原帖，开始录制
                </button>
              ) : (
                <button
                  className="btn pri sm"
                  disabled={
                    busy || current.phase !== "recording" || current.elapsed < 2
                  }
                  onClick={() => run("finishCapture", { id: job.id })}
                >
                  结束并识别
                </button>
              )}
              <button
                className="btn sm"
                disabled={busy}
                onClick={() => run("cancel", { id: job.id })}
              >
                {current.phase === "verify" ? "取消" : "放弃录制"}
              </button>
            </div>
          </>
        ) : (
          <>
            <strong>从手机识别视频号</strong>
            <p>
              {data.qr ? "用微信扫码" : "在微信打开原帖"}
              ，将原视频暂停在开头。开始录制后再播放，到片尾点「结束并识别」。
            </p>
            <div className="video-actions">
              <select
                aria-label="录制手机"
                disabled={loading || busy}
                value={phone}
                onChange={(e) => selectPhone(e.target.value)}
              >
                <option value="">
                  {loading ? "正在查找手机…" : "选择手机"}
                </option>
                {devices.map((d) => (
                  <option key={d.serial} value={d.serial}>
                    {d.model} · {d.serial.slice(-4)}
                  </option>
                ))}
              </select>
              <button
                className="btn sm gh"
                disabled={loading || busy}
                onClick={list}
              >
                刷新
              </button>
              <label>
                最长{" "}
                <input
                  aria-label="录制时限"
                  type="number"
                  min="3"
                  max="900"
                  value={limit || ""}
                  onChange={(e) => setLimit(Number(e.target.value))}
                />{" "}
                秒
              </label>
              <button
                className="btn sm pri"
                disabled={
                  busy ||
                  loading ||
                  pending(job) ||
                  !phone ||
                  !Number.isInteger(limit) ||
                  limit < 3 ||
                  limit > 900
                }
                onClick={go}
              >
                开始录制
              </button>
            </div>
            {error && <p role="alert">{error}</p>}
          </>
        )}
        {job.error && !current && <p role="alert">{job.error}</p>}
      </div>
    </section>
  );
}

function Review({
  run,
  job,
  api,
  refresh,
  analyze,
  attach,
  busy,
}: {
  job: Job;
  run: RunVideo;
  api: Api;
  refresh: () => Promise<void>;
  analyze: () => void;
  attach: () => void;
  busy: boolean;
}) {
  const [data, setData] = useState<Detail>();
  const [error, setError] = useState("");
  const [notice, notify] = useState("");
  const [query, search] = useState("");
  const [tab, choose] = useState<"cues" | "captions" | "analysis">("cues");
  const [range, setRange] = useState<Mark>({ start: 0, end: 0, note: "" });
  const [at, setAt] = useState(0);
  const [saving, save] = useState(false);
  const [broken, unplayable] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const marks = useRef<HTMLDivElement>(null);
  const limit = useRef<number | undefined>(undefined);
  const load = async () => {
    try {
      const detail = await api.video!<Detail>({ action: "detail", id: job.id });
      setData(detail);
      setRange((r) =>
        r.end ? r : { ...r, end: +Math.min(5, detail.duration).toFixed(3) },
      );
    } catch (e) {
      setError(String(e));
    }
  };
  useEffect(() => {
    void load();
  }, [job.id, job.ai]);
  if (!data)
    return <p className="video-muted">{error || "正在读取识别结果…"}</p>;
  if (data.post)
    return (
      <section className="video-post">
        <div className="video-setup">
          <PhoneImport job={job} api={api} data={data} busy={busy} run={run} />
        </div>
        <strong>仅获取到公开文案</strong>
        <div>
          <div className="video-actions">
            <button
              className="btn sm"
              disabled={busy || !!job.capture}
              onClick={attach}
            >
              关联本地视频
            </button>
            {data.link && (
              <button className="btn sm" onClick={() => api.open(data.link!)}>
                打开原帖
              </button>
            )}
          </div>
        </div>
        <p>{data.post}</p>
        <button
          className="btn sm"
          disabled={busy || pending(job)}
          onClick={analyze}
        >
          {pending(job) ? stateName(job) : "分析文案"}
        </button>
        {job.aiError && <p role="alert">{job.aiError}</p>}
        {data.analysis && <p>{data.analysis}</p>}
      </section>
    );
  const jump = (start: number, end?: number) => {
    const v = video.current;
    if (!v) return;
    limit.current = end;
    v.currentTime = start;
    void v
      .play()
      .catch(() => setError("暂时不能播放，请检查原件或浏览器支持的格式"));
  };
  const valid =
    range.start >= 0 &&
    range.end > range.start &&
    range.end <= data.duration + 0.001;
  const textOf = (m: Mark) =>
    data.cues
      .filter((c) => c.end > m.start && c.start < m.end)
      .map((c) => c.text)
      .join(" ");
  const act = async (action: string, mark: Mark, index?: number) => {
    save(true);
    setError("");
    notify("");
    try {
      if (action === "cite") {
        const images: string[] = [];
        const v = video.current;
        if (v && !broken) {
          const before = v.currentTime;
          v.pause();
          limit.current = undefined;
          try {
            for (const t of [
              mark.start,
              (mark.start + mark.end) / 2,
              mark.end - Math.min(0.05, (mark.end - mark.start) / 4),
            ])
              images.push(await frame(v, t));
          } finally {
            v.currentTime = before;
          }
        }
        if (!api.cite) throw Error("当前窗口无法创建引用");
        await api.cite(
          [
            job.name,
            data.link,
            timeLabel(mark.start) + " – " + timeLabel(mark.end),
            mark.note,
            "相交的逐字稿原句（" + data.source + "） " + (textOf(mark) || "无"),
            images.length ? "附起中末三帧，无音频" : "未附画面或音频",
          ]
            .filter(Boolean)
            .join("\n"),
          images,
        );
        notify("已加入对话草稿");
        return;
      }
      const result = await api.video!({ action, id: job.id, mark, index });
      if (action === "export") {
        if (result) notify("已导出到 " + result);
        return;
      }
      await load();
      await refresh();
      notify(action === "mark" ? "标记已保存" : "已移除标记");
      if (action === "mark") {
        requestAnimationFrame(() =>
          marks.current?.lastElementChild?.scrollIntoView({ block: "nearest" }),
        );
      }
    } catch (e) {
      setError(String(e));
    } finally {
      save(false);
    }
  };
  const cueList =
    tab === "analysis"
      ? []
      : data[tab].filter((c) =>
          c.text.toLowerCase().includes(query.trim().toLowerCase()),
        );
  const unavailable = !data.path || broken;
  return (
    <div className="video-review">
      <div className="video-left">
        {data.path && (
          <video
            ref={video}
            className="video-player"
            src={data.path}
            controls
            preload="metadata"
            onError={() => unplayable(true)}
            onTimeUpdate={(e) => {
              const v = e.currentTarget;
              if (
                limit.current !== undefined &&
                v.currentTime >= limit.current
              ) {
                v.pause();
                v.currentTime = limit.current;
                limit.current = undefined;
              }
              setAt(v.currentTime);
            }}
          />
        )}
        {unavailable && (
          <p role="alert">
            原件已移动或当前格式无法预览。可返回队列关联本地
            MP4，已有文字和标记仍可查看。
          </p>
        )}
        <div className="video-counts">
          <span>{data.source}</span>
          <span>
            {timeLabel(at)} / {timeLabel(data.duration)}
          </span>
        </div>
        <div className="video-shots" aria-label="镜头起点">
          {data.shots.map((t, i) => (
            <button
              disabled={unavailable}
              key={t}
              title={"镜头 " + (i + 1) + " · " + timeLabel(t)}
              style={{ flexGrow: (data.shots[i + 1] ?? data.duration) - t }}
              onClick={() => jump(t)}
            />
          ))}
        </div>
      </div>
      <div className="video-editor">
        <h3>
          标记片段 <small>秒 · {data.shots.length} 个镜头</small>
        </h3>
        <div className="video-mark-form">
          {(["start", "end"] as const).map((k) => (
            <label key={k}>
              <button
                className="btn sm gh"
                disabled={unavailable}
                title="取当前播放位置"
                onClick={() => setRange({ ...range, [k]: +at.toFixed(3) })}
              >
                {k === "start" ? "设起点" : "设终点"}
              </button>
              <input
                type="number"
                min="0"
                max={data.duration}
                step=".1"
                aria-label={k === "start" ? "片段开始" : "片段结束"}
                value={Number.isFinite(range[k]) ? range[k] : ""}
                onChange={(e) =>
                  setRange({ ...range, [k]: e.target.valueAsNumber })
                }
              />
            </label>
          ))}
        </div>
        <input
          aria-label="片段备注"
          placeholder="写下想借鉴的手法"
          maxLength={400}
          value={range.note}
          onChange={(e) => setRange({ ...range, note: e.target.value })}
        />
        <div className="video-actions">
          <button
            className="btn sm"
            disabled={!valid || unavailable}
            onClick={() => jump(range.start, range.end)}
          >
            预览片段
          </button>
          <button
            className="btn sm pri"
            disabled={!valid || saving}
            onClick={() => act("mark", range)}
          >
            保存标记
          </button>
          {!valid && <small>请检查起止时间</small>}
        </div>
        {error && <p role="alert">{error}</p>}
        {(saving || notice) && (
          <p role="status">{saving ? "正在处理…" : notice}</p>
        )}
        <div ref={marks}>
          {data.marks.map((m, i) => (
            <section className="video-mark" key={i}>
              <button
                className="btn sm"
                onClick={() => {
                  setRange(m);
                  jump(m.start, m.end);
                }}
              >
                {timeLabel(m.start)}–{timeLabel(m.end)}
              </button>
              <span>{m.note || textOf(m) || "已标记"}</span>
              <div className="video-actions">
                <button
                  className="btn sm"
                  disabled={saving}
                  onClick={() => act("cite", m)}
                >
                  引用到对话
                </button>
                <button
                  className="btn sm"
                  disabled={saving || !data.path}
                  onClick={() => act("export", m)}
                >
                  导出片段
                </button>
                <button
                  className="btn sm gh"
                  disabled={saving}
                  onClick={() => {
                    if (confirm("移除这个标记？原视频不受影响。"))
                      void act("unmark", m, i);
                  }}
                >
                  移除
                </button>
              </div>
            </section>
          ))}
        </div>
      </div>
      <div className="video-right">
        <div className="video-actions">
          {(["cues", "captions", "analysis"] as const).map((key, i) => (
            <button
              className={"btn sm " + (tab === key ? "" : "gh")}
              aria-pressed={tab === key}
              key={key}
              onClick={() => {
                choose(key);
                search("");
              }}
            >
              {["逐字稿", "画面文字", "结构"][i]}
            </button>
          ))}
          <button
            className="btn pri sm"
            disabled={
              busy || pending(job) || !(data.cues.length + data.captions.length)
            }
            onClick={() => {
              choose("analysis");
              analyze();
            }}
          >
            {pending(job)
              ? stateName(job)
              : data.analysis
                ? "重新分析"
                : "AI 分析"}
          </button>
        </div>
        {tab === "analysis" ? (
          <div className="video-analysis">
            <h3>本机统计</h3>
            <div className="video-structure">
              <span>{data.cues.length} 句原文</span>
              <span>{data.captions.length} 处画面文字</span>
              <span>
                平均镜头{" "}
                {(data.duration / Math.max(1, data.shots.length)).toFixed(1)} 秒
              </span>
            </div>
            {["开场", "中段", "收尾"].map((title, i) => {
              const edge = Math.min(5, data.duration / 3);
              const start = [0, edge, data.duration - edge][i],
                end = [edge, data.duration - edge, data.duration][i];
              const cue = data.cues.find(
                (c) => c.start >= start && c.start < end,
              );
              return (
                <button
                  className="video-cue"
                  key={title}
                  onClick={() => {
                    jump(start, end);
                    setRange({ start, end, note: "" });
                  }}
                >
                  <time>
                    {title} · {timeLabel(start)}
                  </time>
                  <span>
                    {data.shots.filter((t) => t >= start && t < end).length}{" "}
                    个镜头起点{cue ? " · " + cue.text : ""}
                  </span>
                </button>
              );
            })}
            <h3>AI 分析结果</h3>
            {job.aiError && <p role="alert">{job.aiError}</p>}
            <p>
              {data.analysis ||
                (pending(job)
                  ? "正在分析，可关闭窗口稍后查看。"
                  : "点击 AI 分析，结合逐字稿与画面文字拆解开场、结构与可借鉴手法。")}
            </p>
          </div>
        ) : (
          <>
            <input
              type="search"
              placeholder={tab === "cues" ? "搜索逐字稿" : "搜索画面文字"}
              aria-label="搜索识别内容"
              value={query}
              onChange={(e) => search(e.target.value)}
            />
            <small>{cueList.length} 条 · 点击原句定位并选中时间段</small>
            <div className="video-cues">
              {!cueList.length && (
                <p className="video-muted">
                  {query
                    ? "没有匹配的文字"
                    : tab === "cues"
                      ? data.source + "，可切换到画面文字查看。"
                      : "没有识别到画面文字"}
                </p>
              )}
              {cueList.map((c, i) => (
                <button
                  key={i}
                  className="video-cue"
                  aria-current={at >= c.start && at < c.end}
                  onClick={() => {
                    jump(c.start);
                    setRange((r) => ({
                      start: c.start,
                      end: c.end,
                      note: r.note,
                    }));
                  }}
                >
                  <time>{timeLabel(c.start)}</time>
                  <span>{c.text}</span>
                </button>
              ))}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
