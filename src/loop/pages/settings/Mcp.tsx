import { useEffect, useState } from "react";
import { loop, McpList, McpServerView, McpTest, RISK, RiskLevel } from "../../api";
import { Dropdown } from "../../ui/Dropdown";
import { CardGrid, Drawer, SectionHead, Tag, Toggle } from "../../ui/kit";
import { AddMcpSheet, commandLine } from "./AddMcpSheet";
import { AuditSheet } from "./AuditSheet";
import { ImportSheet } from "./ImportSheet";
import type { Ctx } from "../../LoopApp";
import { Icon } from "../../ui/icons";

const LEVELS: RiskLevel[] = ["read", "write", "exec"];
const LEVEL_NOTE: Record<RiskLevel, string> = { read: "只看不改，直接放行", write: "会改东西，每次问你", exec: "会运行或删除，每次问你" };

/**
 * MCP: servers the user added, each a set of tools the 对话 can use. Reading goes through;
 * writing and running ask first (a card on whatever page you are on). Nothing is started before
 * the user has said yes to the command, and every call is logged.
 */
export function Mcp({ ctx }: { ctx: Ctx }) {
  const [data, setData] = useState<McpList | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [adding, setAdding] = useState<null | "new" | McpServerView>(null);
  const [audit, setAudit] = useState(false);
  const [importing, setImporting] = useState(false);
  const load = () => loop.mcpList().then(setData).catch((e) => { setData({ servers: [], always: [], harness: "pi", path: "" }); ctx.toast(String(e), true); });
  useEffect(() => { load(); }, []);
  const cur = data?.servers.find((s) => s.name === detail) ?? null;
  const on = data?.servers.filter((s) => s.enabled && s.approvedAt).length ?? 0;

  const act = async (f: () => Promise<unknown>, ok?: string) => {
    try { await f(); if (ok) ctx.toast(ok); } catch (e) { ctx.toast(String(e), true); }
    load();
  };

  return (
    <>
      <SectionHead title="MCP" sub={data ? `共 ${data.servers.length} 个，${on} 个在用。MCP 让对话用上别的工具：文件、笔记、网页、你自己的服务。只读的直接用，会写入或运行的每次先问你。` : "读取中…"}>
        <button className="btn gh" onClick={() => setImporting(true)}>从 Claude Code 导入</button>
        <button className="btn gh" onClick={() => setAudit(true)}>调用记录</button>
        <button className="btn pri" onClick={() => setAdding("new")}><Icon name="plus" size={15}/> 添加</button>
      </SectionHead>
      {data?.harness === "ai-sdk" && (
        <div className="inst-warn row2">
          <span><Icon name="warning" size={14}/> 对话现在用的是旧版引擎，MCP 只在 pi 引擎下生效。</span>
          <span style={{ flex: 1 }} />
          <button className="btn sm" onClick={() => act(() => loop.setHarness("pi"), "对话改用 pi 引擎").then(() => {})}>切到 pi</button>
        </div>
      )}
      {data && (
        <CardGrid>
          {data.servers.map((s) => {
            const state: [string, "mint" | "amber" | "red" | undefined] = !s.approvedAt ? ["还没允许运行", "amber"] : !s.commandFound ? ["找不到命令", "red"] : !s.enabled ? ["已关闭", undefined] : ["可以用", "mint"];
            return (
              <div key={s.name} className={`sk ${s.enabled ? "" : "off"}`} onClick={() => setDetail(s.name)} role="button" tabIndex={0}
                onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), setDetail(s.name))}>
                <div className="sk-h">
                  <span className="sk-ic"><Icon name="mcp" size={17}/></span>
                  <span className="sk-n">{s.name}</span>
                  {s.origin
                    ? <span className="dim hk-n" title="跟着插件一起开关">跟着插件</span>
                    : <Toggle on={s.enabled} onChange={(v) => act(() => loop.mcpSetEnabled(s.name, v))} label={s.enabled ? `关掉「${s.name}」` : `打开「${s.name}」`} />}
                </div>
                <div className="sk-d mono mcp-line">{commandLine(s)}</div>
                <div className="sk-f">
                  <Tag tone={state[1]}>{state[0]}</Tag>
                  {s.origin ? <Tag tone="orange">插件 · {s.origin}</Tag> : <Tag tone={s.url ? "orange" : undefined}>{s.url ? "远程" : "本机"}</Tag>}
                  {s.chat && <Tag>对话</Tag>}
                </div>
              </div>
            );
          })}
          <button className="sk add" onClick={() => setAdding("new")}>
            <span className="sk-plus"><Icon name="plus" size={17}/></span><span>添加一个 MCP</span><span className="dim">粘贴配置或一行命令</span>
          </button>
        </CardGrid>
      )}
      {data && data.always.length > 0 && (
        <div className="card set-card">
          <h4 className="h4">你选了「始终允许」的操作</h4>
          <div className="mcp-always">
            {data.always.map((a) => (
              <span key={`${a.server}/${a.tool}`} className="chip mcp-al">
                {a.server} · {a.tool}
                <button aria-label={`收回「${a.tool}」`} title="收回：下次用到会再问你" onClick={() => act(() => loop.permissionRemove(a.server, a.tool), "收回了")}><Icon name="close" size={14}/></button>
              </span>
            ))}
          </div>
        </div>
      )}
      <div className="src">配置保存在 ~/.loop/settings.json（只有你能读），格式和别处的 MCP 配置一样，可以直接复制过来。手机上干活（交代的事）默认不用 MCP，在每个 MCP 的详情里可以打开。</div>
      {cur && <Detail ctx={ctx} s={cur} onClose={() => setDetail(null)} onEdit={() => setAdding(cur)} act={act} />}
      {adding && <AddMcpSheet ctx={ctx} existing={adding === "new" ? undefined : adding} names={data?.servers.map((s) => s.name) ?? []} onClose={() => setAdding(null)} onDone={() => { setAdding(null); load(); }} />}
      {importing && <ImportSheet ctx={ctx} kinds={["mcp"]} onClose={() => setImporting(false)} onDone={() => { setImporting(false); load(); }} />}
      {audit && <AuditSheet ctx={ctx} onClose={() => setAudit(false)} />}
    </>
  );
}

function Detail({ ctx, s, onClose, onEdit, act }: { ctx: Ctx; s: McpServerView; onClose: () => void; onEdit: () => void; act: (f: () => Promise<unknown>, ok?: string) => Promise<void> }) {
  const [test, setTest] = useState<McpTest | null>(null);
  const [testing, setTesting] = useState(false);
  const [levels, setLevels] = useState<Record<string, RiskLevel>>(s.tools);
  useEffect(() => { setTest(null); setLevels(s.tools); }, [s.name]);
  const run = async () => {
    setTesting(true); setTest(null);
    try { setTest(await loop.mcpTest(s.name)); } catch (e) { ctx.toast(String(e), true); } finally { setTesting(false); }
  };
  const setLevel = async (tool: string, level: RiskLevel | "") => {
    setLevels((l) => { const n = { ...l }; if (level) n[tool] = level; else delete n[tool]; return n; });
    try { await loop.mcpSetToolLevel(s.name, tool, level); } catch (e) { ctx.toast(String(e), true); }
  };
  const remove = async () => { await act(() => loop.mcpRemove(s.name), `删除了「${s.name}」`); onClose(); };
  const pairs = { ...s.env, ...s.headers };
  const mine = !s.origin;
  return (
    <Drawer icon="◈" title={s.name} sub={s.url ? "远程服务" : "本机运行的程序"} width={540} onClose={onClose}
      foot={<>
        {mine && <button className="btn gh" onClick={onEdit}>编辑</button>}
        <button className="btn gh" onClick={() => act(() => loop.mcpRestart(s.name), "已断开，下次用到会重新连接")} disabled={!s.approvedAt}>重新连接</button>
        <span className="sp" />
        {mine ? <button className="btn danger" onClick={remove}>删除</button> : <span className="dim inst-m">来自插件「{s.origin}」，要改去「插件」页</span>}
      </>}>
      <div className="kdr-sec">
        <h4 className="h4">{s.url ? "地址" : "启动命令"}</h4>
        <div className="mono kdr-path">{commandLine(s)}</div>
        {!s.url && s.commandPath && <div className="dim inst-m">找到了：{s.commandPath}</div>}
        {!s.url && !s.commandFound && <div className="inst-warn" style={{ marginTop: 8 }}><Icon name="warning" size={14}/> 找不到「{s.command}」。它没有装，或者不在 Loop 能找到的位置：装好后点「重新连接」，或在「编辑」里写完整路径。</div>}
        {Object.keys(pairs).length > 0 && <div className="dim inst-m" style={{ marginTop: 6 }}>{Object.keys(s.env).length ? "环境变量" : "请求头"}：{Object.keys(pairs).join("、")}（已保存，不显示内容）</div>}
      </div>
      {!s.approvedAt && !mine ? (
        <div className="kdr-sec"><div className="inst-warn"><Icon name="warning" size={14}/> 这个插件的程序还没有你的同意，所以不会启动。去「插件」页看过命令后允许。</div></div>
      ) : !s.approvedAt ? (
        <div className="kdr-sec">
          <div className="inst-warn"><Icon name="warning" size={14}/> 还没有你的同意，所以不会启动。允许后，Loop 会在你的电脑上运行上面这条命令；它能读写你的文件、联网。只允许你信任的来源。</div>
          <button className="btn pri" style={{ marginTop: 10 }} onClick={() => act(() => loop.mcpApprove(s.name), "已允许运行")}>我看过了，允许运行</button>
        </div>
      ) : (
        <div className="kdr-sec">
          <h4 className="h4">使用范围</h4>
          <div className="mcp-scope"><span>对话</span><Toggle on={s.chat} onChange={(v) => act(() => loop.mcpSetScope(s.name, "chat", v))} label="在对话里使用" disabled={!mine} /></div>
          <div className="mcp-scope"><span>手机任务（交代的事）</span><Toggle on={s.errand} onChange={(v) => act(() => loop.mcpSetScope(s.name, "errand", v))} label="在手机任务里使用" disabled={!mine} /></div>
          {s.errand && <div className="inst-warn">手机任务是 Loop 自己在手机上跑的，没人在旁边点允许：只读的工具直接用；会写入或执行的，只有你选过「始终允许」的才会执行，其余一律拒绝（不会停下来等你）。</div>}
        </div>
      )}
      {s.approvedAt && (
        <div className="kdr-sec">
          <div className="row2"><h4 className="h4" style={{ margin: 0 }}>工具</h4><span style={{ flex: 1 }} /><button className="btn sm" disabled={testing || !s.enabled} onClick={run}>{testing ? "连接中…" : test ? "再测一次" : "测试连接"}</button></div>
          {!test && !testing && <div className="dim inst-m" style={{ marginTop: 6 }}>点「测试连接」看它有哪些工具，并可以逐个调整风险级别。</div>}
          {test && !test.ok && <div className="inst-warn" style={{ marginTop: 8 }}><Icon name="warning" size={14}/> {test.error}</div>}
          {test?.ok && (
            <div className="mcp-tools">
              {test.tools.map((t) => (
                <div key={t.name} className="mcp-tool">
                  <div className="mcp-tn"><b>{t.name}</b><span className="dim">{t.description.split("\n")[0]}</span></div>
                  {!mine ? <span className="dim inst-m">{RISK[t.serverLevel]}</span> : <Dropdown size="sm" value={levels[t.name] ?? ""} onChange={(v) => setLevel(t.name, v as RiskLevel | "")}
                    items={[{ value: "", label: `按服务说的 · ${RISK[t.serverLevel]}` }, ...LEVELS.map((l) => ({ value: l, label: RISK[l], note: LEVEL_NOTE[l] }))]} />}
                </div>
              ))}
              <div className="dim inst-m">服务没说清的按「写入」算，宁严勿松。你调整的级别比服务自己说的优先。</div>
            </div>
          )}
        </div>
      )}
    </Drawer>
  );
}
