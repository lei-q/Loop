import { useMemo, useState } from "react";
import { loop, McpServerInput, McpServerView } from "../../api";
import { Sheet } from "../../ui/Sheet";
import type { Ctx } from "../../LoopApp";
import { Icon } from "../../ui/icons";

type Mode = "paste" | "form";
const MASK = "••••••";
const EXAMPLE = `{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/Users/你/Documents"]
    }
  }
}`;

const lines = (t: string) => t.split("\n").map((l) => l.trim()).filter(Boolean);
/** Parse `KEY=VALUE` lines into a map. A line without "=" is an error the user can fix. */
function parsePairs(t: string, what: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const l of lines(t)) {
    const i = l.indexOf("=");
    if (i <= 0) throw new Error(`${what}要写成 名字=值，这一行不是：${l}`);
    out[l.slice(0, i).trim()] = l.slice(i + 1).trim();
  }
  return out;
}
const pairsText = (m: Record<string, string>) => Object.entries(m).map(([k, v]) => `${k}=${v}`).join("\n");
export const commandLine = (s: { command: string; args: string[]; url: string }) =>
  s.url || [s.command, ...s.args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a))].join(" ");

const blank: McpServerInput = { description: "", command: "", args: [], env: {}, cwd: "", url: "", headers: {}, enabled: true, chat: true, errand: false, approvedAt: null, tools: {} };

/**
 * 添加 / 编辑 MCP. Pasting is the usual way (the JSON other tools show, or one `npx …` line);
 * the form is for writing one by hand and for editing. Before anything is saved the command is
 * shown in full and has to be allowed by ticking the box: nothing runs before that.
 */
export function AddMcpSheet({ ctx, existing, names, onDone, onClose }: { ctx: Ctx; existing?: McpServerView; names: string[]; onDone: () => void; onClose: () => void }) {
  const [mode, setMode] = useState<Mode>(existing ? "form" : "paste");
  const [text, setText] = useState("");
  const [found, setFound] = useState<{ name: string; server: McpServerInput }[] | null>(null);
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  // form
  const [name, setName] = useState(existing?.name ?? "");
  const [remote, setRemote] = useState(!!existing?.url);
  const [command, setCommand] = useState(existing?.command ?? "");
  const [args, setArgs] = useState((existing?.args ?? []).join("\n"));
  const [url, setUrl] = useState(existing?.url ?? "");
  const [env, setEnv] = useState(pairsText(existing?.env ?? {}));
  const [headers, setHeaders] = useState(pairsText(existing?.headers ?? {}));
  const [cwd, setCwd] = useState(existing?.cwd ?? "");

  const parse = async () => {
    setBusy(true); setErr("");
    try { const r = await loop.mcpParse(text); setFound(r); setAck(false); } catch (e) { setErr(String(e)); } finally { setBusy(false); }
  };
  const renameFound = (i: number, n: string) => setFound((f) => f && f.map((x, j) => (j === i ? { ...x, name: n } : x)));
  const bad = (n: string) => !/^[A-Za-z0-9_-]{1,32}$/.test(n);

  const formServer = (): McpServerInput => ({
    ...(existing ? { ...blank, enabled: existing.enabled, chat: existing.chat, errand: existing.errand, tools: existing.tools } : blank),
    command: remote ? "" : command.trim(), args: remote ? [] : lines(args), url: remote ? url.trim() : "", cwd: remote ? "" : cwd.trim(),
    env: remote ? {} : parsePairs(env, "环境变量"), headers: remote ? parsePairs(headers, "请求头") : {},
  });
  // Editing: a different program or address has to be allowed again.
  const changed = useMemo(() => {
    if (!existing) return true;
    try {
      const x = formServer();
      return x.command !== existing.command || x.url !== existing.url || x.cwd !== existing.cwd || JSON.stringify(x.args) !== JSON.stringify(existing.args)
        || JSON.stringify(x.env) !== JSON.stringify(existing.env) || JSON.stringify(x.headers) !== JSON.stringify(existing.headers);
    } catch { return true; }
  }, [existing, remote, command, args, url, env, headers, cwd]);

  const saveAll = async (items: { name: string; server: McpServerInput }[], approve: boolean) => {
    setBusy(true); setErr("");
    try {
      for (const it of items) await loop.mcpSave(it.name, it.server, approve);
      ctx.toast(items.length > 1 ? `添加了 ${items.length} 个 MCP` : `「${items[0].name}」${approve ? "已添加，可以用了" : "已保存"}`);
      onDone();
    } catch (e) { setErr(String(e)); } finally { setBusy(false); }
  };
  const submit = () => {
    if (mode === "paste" && found) return saveAll(found, true);
    try {
      const server = formServer();
      if (!name.trim() || bad(name.trim())) return setErr("名字只能用字母、数字、- 和 _（最多 32 个字）");
      if (!server.command && !server.url) return setErr("要填启动命令，或者服务地址");
      return saveAll([{ name: name.trim(), server }], changed && ack);
    } catch (e) { setErr((e as Error).message); }
  };
  const ready = mode === "paste" ? !!found?.length && ack && found.every((f) => !bad(f.name)) : !!name.trim() && (!changed || ack);
  const AckBox = ({ list }: { list: string[] }) => (
    <label className="inst-ow mcp-ack">
      <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
      <span>我看过了：这会在我的电脑上运行<b> {list.join("；")} </b>。它能读写我的文件、联网，只允许我信任的来源</span>
    </label>
  );

  return (
    <Sheet icon="◈" title={existing ? `编辑「${existing.name}」` : "添加 MCP"} sub="MCP 让 Loop 的对话用上别的工具和数据：文件、笔记、网页、你自己的服务" width={680} onClose={onClose}
      foot={<>
        <span className="sp" />
        {mode === "paste" && found && <button className="btn gh" disabled={busy} onClick={() => { setFound(null); setErr(""); }}>重新粘贴</button>}
        <button className="btn gh" onClick={onClose}>取消</button>
        {mode === "paste" && !found
          ? <button className="btn pri" disabled={busy || !text.trim()} onClick={parse}>{busy ? "解析中…" : "解析一下"}</button>
          : <button className="btn pri" disabled={busy || !ready} onClick={submit}>{busy ? "保存中…" : existing ? (changed && ack ? "保存并允许运行" : "保存") : "添加并允许运行"}</button>}
      </>}>
      <div className="inst">
        {!existing && <span className="seg">{([["paste", "粘贴配置"], ["form", "手动填写"]] as const).map(([k, l]) => <button key={k} className={mode === k ? "on" : ""} onClick={() => { setMode(k); setErr(""); setAck(false); }}>{l}</button>)}</span>}
        {mode === "paste" && !found && <>
          <div className="dim inst-h">粘贴别处给你的配置（<span className="mono">mcpServers</span> 那一段 JSON），或者一行启动命令，比如 <span className="mono">npx -y @modelcontextprotocol/server-everything</span>。</div>
          <textarea className="inst-ta" value={text} onChange={(e) => setText(e.target.value)} placeholder={EXAMPLE} autoFocus />
        </>}
        {mode === "paste" && found && <>
          <div className="inst-list">
            {found.map((f, i) => (
              <div key={i} className="inst-it on mcp-found">
                <span className="inst-ic"><Icon name="mcp" size={17}/></span>
                <span className="inst-tx">
                  <span className="inst-n">
                    <input className="mcp-name" value={f.name} onChange={(e) => renameFound(i, e.target.value)} aria-label="名字" />
                    {names.includes(f.name) && <span className="ktag amber">已有同名，会覆盖</span>}
                    {bad(f.name) && <span className="ktag red">名字只能用字母、数字、- 和 _</span>}
                  </span>
                  <span className="mono mcp-cmd">{commandLine(f.server)}</span>
                  {Object.keys({ ...f.server.env, ...f.server.headers }).length > 0 && <span className="dim inst-m">带了 {Object.keys({ ...f.server.env, ...f.server.headers }).join("、")}（保存后只显示 {MASK}）</span>}
                </span>
              </div>
            ))}
          </div>
          <AckBox list={found.map((f) => commandLine(f.server))} />
        </>}
        {mode === "form" && <div className="form mcp-form">
          <label>名字<input value={name} disabled={!!existing} onChange={(e) => setName(e.target.value)} placeholder="filesystem" /></label>
          <span className="seg seg-sm">{([[false, "本地命令"], [true, "远程地址"]] as const).map(([k, l]) => <button key={String(k)} className={remote === k ? "on" : ""} onClick={() => setRemote(k)}>{l}</button>)}</span>
          {!remote ? <>
            <label>启动命令<input value={command} onChange={(e) => setCommand(e.target.value)} placeholder="npx" /></label>
            <label>参数（一行一个）<textarea className="mcp-ta" value={args} onChange={(e) => setArgs(e.target.value)} placeholder={"-y\n@modelcontextprotocol/server-filesystem\n/Users/你/Documents"} /></label>
            <label>环境变量（一行一个，名字=值，选填）<textarea className="mcp-ta" value={env} onChange={(e) => setEnv(e.target.value)} placeholder="GITHUB_TOKEN=…" /></label>
            <label>工作目录（选填）<input value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder="留空就是 ~/.loop" /></label>
          </> : <>
            <label>服务地址<input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/mcp" /></label>
            <label>请求头（一行一个，名字=值，选填）<textarea className="mcp-ta" value={headers} onChange={(e) => setHeaders(e.target.value)} placeholder="Authorization=Bearer …" /></label>
          </>}
          {existing && <div className="dim inst-m">带 {MASK} 的值是已经保存的密钥，不改就保持原样。</div>}
          {changed && <AckBox list={[(() => { try { return commandLine(formServer()); } catch { return "…"; } })()]} />}
        </div>}
        {err && <div className="down inst-err">{err}</div>}
        <div className="src">密钥和令牌只保存在这台电脑的 settings.json 里（只有你能读）。每次用到会写入或执行的工具，Loop 都会先问你。</div>
      </div>
    </Sheet>
  );
}
