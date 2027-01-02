import { useEffect, useRef, useState } from "react";
import { AccountView, ago, BusinessReference, loop } from "../api";
import { Avatar, platformName } from "./Platform";
import { Icon } from "./icons";
import "./memory.css";
import { UserError } from "./developerMode";

type Props = {
  accounts: AccountView[];
  accountId?: string;
  seed?: string;
  toast: (msg: string, bad?: boolean) => void;
  editing: (value: boolean) => void;
};

function fresh(accountId?: string, seed = ""): BusinessReference {
  return {
    id: "",
    title: seed
      .split("\n")[0]
      .replace(/^#+\s*/, "")
      .slice(0, 48),
    body: seed,
    source: "",
    accountIds: accountId ? [accountId] : [],
    revision: 0,
    updatedAt: 0,
  };
}

function encode(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("文件读取失败"));
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.readAsDataURL(file);
  });
}

export function References({ accounts, accountId, seed, toast, editing }: Props) {
  const [docs, setDocs] = useState<BusinessReference[]>([]);
  const [draft, setDraft] = useState<BusinessReference | null>(() => (seed ? fresh(accountId, seed) : null));
  const [file, setFile] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("全部");
  const categoryOf = (doc: BusinessReference) =>
    doc.source ? "文件与资料" : /品牌|产品|商品|报价|价目/.test(doc.title) ? "品牌与产品" : "业务知识";
  const pick = useRef<HTMLInputElement>(null);
  const load = () =>
    loop
      .references()
      .then(setDocs)
      .catch((e) => setError(String(e)));
  useEffect(() => {
    void load();
  }, []);
  function open(doc: BusinessReference | null) {
    setDraft(doc);
    setFile(undefined);
    setError("");
    editing(!!doc);
  }
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  const label = (id: string) => accounts.find((a) => a.id === id)?.handle ?? "账号已移除";
  const items = docs.filter(
    (d) =>
      (!accountId || d.accountIds.includes(accountId)) &&
      (category === "全部" || categoryOf(d) === category) &&
      [d.title, d.body, d.source, ...d.accountIds.map(label)]
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const notice = error && (
    <div role="alert" className="ref-error">
      <UserError error={error} />
    </div>
  );
  if (!draft)
    return (
      <section className="ref-panel">
        <div className="row2">
          <h3>业务资料</h3>
          <span className="sp" />
          <button className="btn sm pri" disabled={!accounts.length} onClick={() => open(fresh(accountId))}>
            <Icon name="plus" size={14} />
            添加资料
          </button>
        </div>
        <p className="dim">
          {!accounts.length
            ? "先添加一个账号，就可以为它保存业务资料。"
            : accountId
              ? "这里只显示授权给 " + label(accountId) + " 的资料。"
              : "每份资料独立指定可用账号。共用资料的账号仍各自保留人设和经历。"}
        </p>
        {notice}
        {!!docs.length && (
          <input
            type="search"
            placeholder="搜索标题、正文或关联账号"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        )}
        {!!docs.length && <div className="mc-tabs">
          {["全部","品牌与产品","业务知识","文件与资料"].map(name =>
            <button key={name} aria-pressed={category===name} onClick={()=>setCategory(name)}>{name}</button>)}
        </div>}
        {!items.length && !error && (
          <div className="ref-empty">
            {query || category!=="全部" ? "没有匹配的资料" : "还没有资料。可以添加价目表、产品说明或常见问题。"}
          </div>
        )}
        {items.map((doc) => (
          <button className="ref-card" key={doc.id} onClick={() => open(doc)}>
            <b>{doc.title}</b>
            <small>{categoryOf(doc)} · {ago(doc.updatedAt)}</small>
            <span>{doc.body}</span>
            <small>
              {doc.accountIds.length ? doc.accountIds.map(label).join(" · ") : "未关联账号"}
              {doc.source && "　/　" + doc.source}
            </small>
          </button>
        ))}
      </section>
    );

  async function importFile(doc: BusinessReference, source: File) {
    const media = /^(application\/pdf|image\/(png|jpeg|webp))$/.test(source.type);
    if (source.size > (media ? 20 : 1) * 1048576) throw new Error(media ? "文件不能超过 20 MB" : "文本不能超过 1 MB");
    if (media && !confirm("将把这份文件发送给已配置的对话模型提取文字。核对并保存后，所选账号才能引用。继续吗？"))
      return;
    const bytes = await encode(source);
    const body = media
      ? await loop.referenceExtract(source.type, bytes)
      : new TextDecoder("utf-8", { fatal: true }).decode(await source.arrayBuffer());
    setFile(bytes);
    setDraft({
      ...doc,
      title: doc.title || source.name.replace(/\.[^.]+$/, "").slice(0, 120),
      body,
      source: source.name,
    });
  }
  return (
    <section className="ref-panel">
      <div className="row2">
        <h3>{draft.id ? "编辑资料" : "添加资料"}</h3>
        <span className="sp" />
        {!draft.id && !draft.source && (
          <>
            <input
              ref={pick}
              hidden
              type="file"
              accept=".txt,.md,.csv,.tsv,.json,.pdf,.jpg,.jpeg,.png,.webp"
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f && (!draft.body || confirm("导入文件将替换当前正文，继续吗？")))
                  void run(() => importFile(draft, f));
              }}
            />
            <button disabled={busy} className="btn sm" onClick={() => pick.current?.click()}>
              <Icon name="upload" size={14} />
              导入文件
            </button>
          </>
        )}
        {draft.id && draft.source && (
          <button
            className="btn sm"
            disabled={busy}
            onClick={() =>
              run(async () => {
                const data = atob(await loop.referenceOriginal(draft.id));
                const url = URL.createObjectURL(new Blob([Uint8Array.from(data, (c) => c.charCodeAt(0))]));
                const a = document.createElement("a");
                a.href = url;
                a.download = draft.source;
                a.click();
                setTimeout(() => URL.revokeObjectURL(url), 30000);
              })
            }
          >
            下载原件
          </button>
        )}
      </div>
      {notice}
      <input
        aria-label="资料标题"
        maxLength={120}
        placeholder="资料标题，例如「春季产品报价」"
        value={draft.title}
        disabled={busy}
        onChange={(e) => setDraft({ ...draft, title: e.target.value })}
      />
      <textarea
        aria-label="资料正文"
        rows={7}
        placeholder="粘贴要引用的内容，或导入文本、CSV、PDF 和图片。"
        value={draft.body}
        disabled={busy}
        onChange={(e) => setDraft({ ...draft, body: e.target.value })}
      />
      <small>
        {draft.source
          ? "原件 · " + draft.source + "　请核对正文中的价格、日期与条件。账号仅引用保存的正文。"
          : "文本在本地读取，PDF 和图片需用对话模型提取文字。"}
      </small>
      <div className="row2">
        <b>可用账号</b>
        <small>{draft.accountIds.length === 1 ? "仅此账号" : draft.accountIds.length + " 个账号"}</small>
      </div>
      <div className="ref-accounts">
        {accounts.map((a) => (
          <label key={a.id}>
            <input
              type="checkbox"
              disabled={busy}
              checked={draft.accountIds.includes(a.id)}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  accountIds: e.target.checked
                    ? [...draft.accountIds, a.id]
                    : draft.accountIds.filter((id) => id !== a.id),
                })
              }
            />
            <Avatar a={a} size={23} />
            <span>{a.handle}</span>
            <small>
              {platformName(a.platform)} · {a.phoneId}
            </small>
          </label>
        ))}
      </div>
      {draft.accountIds.length > 1 && (
        <small>修改正文会同步到所有勾选的账号。取消勾选后，后续检索不再引用，已有对话和草稿保留。</small>
      )}
      {draft.accountIds.some((id) => !accounts.some((a) => a.id === id)) && (
        <small>保存时将解除已移除账号的关联。</small>
      )}
      <div className="row2">
        {draft.id && (
          <button
            className="btn sm rd"
            disabled={busy}
            onClick={() => {
              if (confirm("删除这份资料和原件？所有关联账号都将停止引用。"))
                void run(async () => {
                  await loop.referenceRemove(draft);
                  open(null);
                  await load();
                  toast("资料已删除");
                });
            }}
          >
            删除资料
          </button>
        )}
        <span className="sp" />
        <button className="btn sm" disabled={busy} onClick={() => open(null)}>
          取消
        </button>
        <button
          className="btn sm pri"
          disabled={
            busy || !draft.title.trim() || !draft.body.trim() || !accounts.some((a) => draft.accountIds.includes(a.id))
          }
          onClick={() =>
            run(async () => {
              const accountIds = draft.accountIds.filter((id) => accounts.some((a) => a.id === id));
              await loop.referenceSave({ ...draft, accountIds }, file);
              open(null);
              setQuery("");
              setCategory("全部");
              await load();
              toast("已保存 · " + accountIds.map(label).join("、"));
            })
          }
        >
          {busy ? "处理中…" : "保存资料"}
        </button>
      </div>
    </section>
  );
}
