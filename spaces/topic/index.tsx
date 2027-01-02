import { useEffect, useMemo, useRef, useState } from "react";
import type { SpaceProps } from "../sdk";
import "./style.css";

type Stage = "准备开始" | "制作中" | "已完成";
type SourceKind = "创意橱窗" | "会议" | "AIGC 素材";

type Candidate = {
  id: string;
  title: string;
  note: string;
  source: SourceKind;
  createdAt: number;
};

type Topic = {
  id: string;
  title: string;
  angle: string;
  nextAction: string;
  stage: Stage;
  sources: Candidate[];
  updatedAt: number;
};

type Store = { candidates: Candidate[]; topics: Topic[] };
type DialogKind = "candidate" | "topic" | null;

const STORAGE = "loop.topic.workspace.v1";
const stages: Stage[] = ["准备开始", "制作中", "已完成"];
const sourceKinds: SourceKind[] = ["创意橱窗", "会议", "AIGC 素材"];

function makeId(prefix: string) {
  return `${prefix}-${crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`}`;
}

function readStore(): Store {
  try {
    const raw = localStorage.getItem(STORAGE);
    if (!raw) return { candidates: [], topics: [] };
    const value = JSON.parse(raw) as Store;
    if (!Array.isArray(value.candidates) || !Array.isArray(value.topics)) return { candidates: [], topics: [] };
    return value;
  } catch {
    return { candidates: [], topics: [] };
  }
}

function dateText(at: number) {
  return new Date(at).toLocaleDateString("zh-CN", { month: "short", day: "numeric" });
}

function sourceClass(source: SourceKind) {
  return source === "会议" ? "meeting" : source === "AIGC 素材" ? "aigc" : "creative";
}

function EmptyState({ onAdd, onCreate, pool }: { onAdd: () => void; onCreate: () => void; pool: boolean }) {
  return (
    <section className="topic-empty">
      <span className="topic-empty-mark">+</span>
      <h2>{pool ? "选题池还是空的" : "还没有正式选题"}</h2>
      <p>{pool ? "把创意、会议里的判断或 AIGC 素材先放在这里，成熟后再形成选题。" : "从选题池形成一个方向，或直接新建一个已经想清楚的选题。"}</p>
      <div className="topic-empty-actions">
        {pool ? <button className="btn pri" onClick={onAdd}>加入选题池</button> : <button className="btn pri" onClick={onCreate}>新建选题</button>}
        {pool && <button className="btn gh" onClick={onCreate}>直接新建选题</button>}
      </div>
    </section>
  );
}

export default function TopicSpace({ toast }: SpaceProps) {
  const [store, setStore] = useState<Store>(() => readStore());
  const [view, setView] = useState<"topics" | "pool">("topics");
  const [selectedId, setSelectedId] = useState("");
  const [query, setQuery] = useState("");
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [editingCandidate, setEditingCandidate] = useState<Candidate | undefined>();
  const [topicSource, setTopicSource] = useState<Candidate[]>([]);
  const [draftTitle, setDraftTitle] = useState("");
  const [draftNote, setDraftNote] = useState("");
  const [draftSource, setDraftSource] = useState<SourceKind>("创意橱窗");
  const [draftAngle, setDraftAngle] = useState("");
  const [draftNext, setDraftNext] = useState("");
  const dialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    localStorage.setItem(STORAGE, JSON.stringify(store));
  }, [store]);

  useEffect(() => {
    if (!store.topics.some(topic => topic.id === selectedId)) setSelectedId(store.topics[0]?.id ?? "");
  }, [store.topics, selectedId]);

  const selected = store.topics.find(topic => topic.id === selectedId);
  const visibleTopics = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return store.topics;
    return store.topics.filter(topic => [topic.title, topic.angle, topic.nextAction, ...topic.sources.map(source => source.title)].join(" ").toLowerCase().includes(q));
  }, [query, store.topics]);
  const visibleCandidates = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return store.candidates;
    return store.candidates.filter(candidate => [candidate.title, candidate.note, candidate.source].join(" ").toLowerCase().includes(q));
  }, [query, store.candidates]);

  function openDialog(kind: Exclude<DialogKind, null>, candidate?: Candidate) {
    setDialog(kind);
    setEditingCandidate(candidate);
    setTopicSource(candidate ? [candidate] : []);
    setDraftTitle(candidate?.title ?? "");
    setDraftNote(candidate?.note ?? "");
    setDraftSource(candidate?.source ?? "创意橱窗");
    setDraftAngle("");
    setDraftNext("");
    requestAnimationFrame(() => dialogRef.current?.showModal());
  }

  function closeDialog() {
    dialogRef.current?.close();
    setDialog(null);
    setEditingCandidate(undefined);
    setTopicSource([]);
  }

  function addCandidate() {
    const title = draftTitle.trim();
    if (!title) return;
    const candidate: Candidate = {
      id: editingCandidate?.id ?? makeId("candidate"),
      title,
      note: draftNote.trim(),
      source: draftSource,
      createdAt: editingCandidate?.createdAt ?? Date.now(),
    };
    setStore(current => ({
      ...current,
      candidates: editingCandidate ? current.candidates.map(item => item.id === candidate.id ? candidate : item) : [candidate, ...current.candidates],
    }));
    closeDialog();
    setView("pool");
    toast(editingCandidate ? "已更新选题池内容" : "已加入选题池");
  }

  function createTopic() {
    const title = draftTitle.trim();
    if (!title) return;
    const topic: Topic = {
      id: makeId("topic"),
      title,
      angle: draftAngle.trim(),
      nextAction: draftNext.trim() || "补充选题角度",
      stage: "准备开始",
      sources: topicSource,
      updatedAt: Date.now(),
    };
    setStore(current => ({
      candidates: current.candidates.filter(candidate => !topicSource.some(source => source.id === candidate.id)),
      topics: [topic, ...current.topics],
    }));
    setSelectedId(topic.id);
    setView("topics");
    closeDialog();
    toast("已形成正式选题");
  }

  function promote(candidate: Candidate) {
    openDialog("topic", candidate);
  }

  function dismiss(candidate: Candidate) {
    setStore(current => ({ ...current, candidates: current.candidates.filter(item => item.id !== candidate.id) }));
    toast("已从选题池移除");
  }

  function updateTopic(change: Partial<Topic>) {
    if (!selected) return;
    const updated = { ...selected, ...change, updatedAt: Date.now() };
    setStore(current => ({ ...current, topics: current.topics.map(topic => topic.id === selected.id ? updated : topic) }));
  }

  function openCreateTopic() {
    openDialog("topic");
  }

  return (
    <div className="page topic-layout">
      <header className="space-header topic-header">
        <div className="space-heading">
          <h1>选题</h1>
          <p>把分散的线索收成可推进的内容方向</p>
        </div>
        <nav className="space-nav" aria-label="选题视图">
          <button className={view === "topics" ? "on" : ""} aria-pressed={view === "topics"} onClick={() => setView("topics")}>正式选题 <span className="space-count">{store.topics.length}</span></button>
          <button className={view === "pool" ? "on" : ""} aria-pressed={view === "pool"} onClick={() => setView("pool")}>选题池 <span className="space-count">{store.candidates.length}</span></button>
        </nav>
        <div className="topic-tools">
          <label className="topic-search">
            <span aria-hidden="true">⌕</span>
            <input type="search" aria-label="搜索选题" placeholder="搜索标题、角度或来源" value={query} onChange={event => setQuery(event.target.value)} />
          </label>
          <button className="btn" onClick={() => openDialog("candidate")}>加入选题池</button>
          <button className="btn pri" onClick={openCreateTopic}>新建选题</button>
        </div>
      </header>

      {view === "topics" ? (
        <div className="topic-workbench">
          <section className="topic-list-panel" aria-label="正式选题列表">
            <div className="topic-panel-head"><div><h2>正在推进</h2><span>{visibleTopics.length} 个选题</span></div><span className="topic-panel-hint">先看角度和下一步</span></div>
            {visibleTopics.length ? <div className="topic-list">
              {visibleTopics.map(topic => <button key={topic.id} className={`topic-row ${topic.id === selected?.id ? "on" : ""}`} data-row={topic.id} onClick={() => setSelectedId(topic.id)}>
                <span className={`topic-stage-dot ${topic.stage === "制作中" ? "active" : topic.stage === "已完成" ? "done" : ""}`} />
                <span className="topic-row-copy"><strong>{topic.title}</strong><small>{topic.angle || "还没有补充角度"}</small><span>{topic.sources.length ? `来源 ${topic.sources.length} 个` : "暂无来源"} · {dateText(topic.updatedAt)}</span></span>
                <span className="topic-stage">{topic.stage}</span>
              </button>)}
            </div> : <EmptyState onAdd={() => setView("pool")} onCreate={openCreateTopic} pool={false} />}
          </section>
          {selected ? <TopicDetail topic={selected} onChange={updateTopic} /> : <section className="topic-detail-panel topic-detail-empty"><span>选一个正式选题</span><p>这里会显示选题角度、来源和下一步。</p></section>}
        </div>
      ) : (
        <section className="topic-pool-panel" aria-label="选题池">
          <div className="topic-panel-head"><div><h2>选题池</h2><span>还没形成方向的内容先放这里</span></div><span className="topic-panel-hint">来源内容仍保留在原空间</span></div>
          {visibleCandidates.length ? <div className="candidate-list">
            {visibleCandidates.map(candidate => <article className="candidate-row" key={candidate.id}>
              <div className="candidate-main"><span className={`topic-source ${sourceClass(candidate.source)}`}>{candidate.source}</span><h3>{candidate.title}</h3>{candidate.note && <p>{candidate.note}</p>}<small>加入于 {dateText(candidate.createdAt)}</small></div>
              <div className="candidate-actions"><button className="btn pri" onClick={() => promote(candidate)}>形成选题</button><button className="btn gh" onClick={() => openDialog("candidate", candidate)}>编辑</button><button className="btn gh" onClick={() => dismiss(candidate)}>忽略</button></div>
            </article>)}
          </div> : <EmptyState onAdd={() => openDialog("candidate")} onCreate={openCreateTopic} pool />}
        </section>
      )}

      <dialog ref={dialogRef} className="topic-dialog" onCancel={closeDialog} onClose={() => setDialog(null)}>
        <header><div><h2>{dialog === "candidate" ? (editingCandidate ? "编辑选题池内容" : "加入选题池") : "形成正式选题"}</h2><p>{dialog === "candidate" ? "先保留线索，之后再决定是否推进。" : "只填写现在已经清楚的部分，其他内容可以之后补充。"}</p></div><button className="btn gh" aria-label="关闭" onClick={closeDialog}>×</button></header>
        <div className="topic-form">
          <label><span>{dialog === "candidate" ? "内容标题" : "选题标题"}</span><input autoFocus value={draftTitle} onChange={event => setDraftTitle(event.target.value)} placeholder={dialog === "candidate" ? "例如：新手第一次使用为什么会卡住" : "写下准备围绕什么展开"} /></label>
          {dialog === "candidate" ? <>
            <label><span>来源</span><select value={draftSource} onChange={event => setDraftSource(event.target.value as SourceKind)}>{sourceKinds.map(source => <option key={source}>{source}</option>)}</select></label>
            <label><span>补充说明 <em>可选</em></span><textarea rows={3} value={draftNote} onChange={event => setDraftNote(event.target.value)} placeholder="记录原话、问题或值得继续看的地方" /></label>
          </> : <>
            <label><span>一句话角度 <em>可选</em></span><textarea rows={3} value={draftAngle} onChange={event => setDraftAngle(event.target.value)} placeholder="这个选题准备从什么角度讲" /></label>
            <label><span>下一步</span><input value={draftNext} onChange={event => setDraftNext(event.target.value)} placeholder="例如：先整理三个真实案例" /></label>
            {topicSource.length > 0 && <div className="topic-form-sources"><span>将保留来源</span>{topicSource.map(source => <span className={`topic-source ${sourceClass(source.source)}`} key={source.id}>{source.source} · {source.title}</span>)}</div>}
          </>}
        </div>
        <footer><button className="btn gh" onClick={closeDialog}>取消</button><button className="btn pri" disabled={!draftTitle.trim()} onClick={dialog === "candidate" ? addCandidate : createTopic}>{dialog === "candidate" ? "加入选题池" : "形成正式选题"}</button></footer>
      </dialog>
    </div>
  );
}

function TopicDetail({ topic, onChange }: { topic: Topic; onChange: (change: Partial<Topic>) => void }) {
  return (
    <section className="topic-detail-panel" aria-label="正式选题详情">
      <div className="topic-detail-top"><span className={`topic-stage-label ${topic.stage === "制作中" ? "active" : topic.stage === "已完成" ? "done" : ""}`}>{topic.stage}</span><span>更新于 {dateText(topic.updatedAt)}</span></div>
      <h2>{topic.title}</h2>
      <label className="topic-detail-field"><span>一句话角度</span><textarea rows={3} value={topic.angle} placeholder="补充这个选题准备从什么角度讲" onChange={event => onChange({ angle: event.target.value })} /></label>
      <label className="topic-detail-field"><span>下一步动作</span><input value={topic.nextAction} onChange={event => onChange({ nextAction: event.target.value })} /></label>
      <div className="topic-detail-field"><span>当前阶段</span><div className="topic-stage-select">{stages.map(stage => <button key={stage} className={topic.stage === stage ? "on" : ""} onClick={() => onChange({ stage })}>{stage}</button>)}</div></div>
      <div className="topic-detail-field"><span>来源依据 · {topic.sources.length}</span>{topic.sources.length ? <div className="topic-source-list">{topic.sources.map(source => <div className="topic-source-card" key={source.id}><span className={`topic-source ${sourceClass(source.source)}`}>{source.source}</span><strong>{source.title}</strong>{source.note && <small>{source.note}</small>}</div>)}</div> : <p className="topic-muted">还没有关联来源。之后可以从选题池补充。</p>}</div>
      <div className="topic-detail-next"><strong>准备好后</strong><span>把下一步交给内容制作流程</span><button className="btn" onClick={() => onChange({ stage: "制作中", nextAction: "进入内容制作" })}>开始制作</button></div>
    </section>
  );
}
