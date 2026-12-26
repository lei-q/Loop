import { useEffect, useState } from "react";
import { loop, PluginView } from "../../api";
import { CardGrid, Drawer, SectionHead, Tag, Toggle } from "../../ui/kit";
import { ImportSheet } from "./ImportSheet";
import { InstallSheet } from "./InstallSheet";
import type { Ctx } from "../../LoopApp";
import { Icon } from "../../ui/icons";

/**
 * 插件: a bundle of skills, MCP servers and hooks, installed and switched as one (the same
 * layout Claude Code plugins use). Skills are text, so they work as soon as the plugin is on; the
 * programs it brings (MCP servers, hooks) wait until the user has read the commands and said yes.
 */
export function Plugins({ ctx }: { ctx: Ctx }) {
  const [list, setList] = useState<PluginView[] | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const [importing, setImporting] = useState(false);
  const load = () => loop.pluginsList().then(setList).catch((e) => { setList([]); ctx.toast(String(e), true); });
  useEffect(() => { load(); }, []);
  const cur = list?.find((p) => p.id === detail) ?? null;
  const act = async (f: () => Promise<unknown>, ok?: string) => {
    try { await f(); await ctx.sma.refresh(); if (ok) ctx.toast(ok); } catch (e) { ctx.toast(String(e), true); }
    load();
  };
  const toggle = (p: PluginView, enabled: boolean) => act(async () => {
    await loop.pluginSetEnabled(p.id, enabled);
    if (p.id === "sma" && enabled && p.approvedAt && ctx.sma.desktop) await loop.smaEnvCheck();
  });
  const state = (p: PluginView): [string, "mint" | "amber" | undefined] =>
    !p.enabled ? ["已关闭", undefined] : p.needsApproval && !p.approvedAt ? ["程序还没允许运行", "amber"] : ["在用", "mint"];

  return (
    <>
      <SectionHead title="插件" sub={list ? `共 ${list.length} 个。一个插件把技能、MCP 和 hook 打成一包，一起装、一起开关。格式和 Claude Code 的插件一样。` : "读取中…"}>
        {ctx.sma.desktop && list && !list.some(p => p.id === "sma") && <button className="btn gh" onClick={() => act(loop.smaEnvInstall, "已安装 SMA，正在准备运行环境")}>安装 SMA</button>}
        <button className="btn gh" onClick={() => setImporting(true)}>从 Claude Code 导入</button>
        <button className="btn pri" onClick={() => setInstalling(true)}><Icon name="plus" size={15}/> 安装</button>
      </SectionHead>
      {list && (
        <CardGrid>
          {list.map((p) => {
            const [label, tone] = state(p);
            return (
              <div key={p.id} className={`sk ${p.enabled ? "" : "off"}`} onClick={() => setDetail(p.id)} role="button" tabIndex={0}
                onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), setDetail(p.id))}>
                <div className="sk-h">
                  <span className="sk-ic"><Icon name="plugin" size={17}/></span>
                  <span className="sk-n">{p.name}{p.version && <span className="dim plg-v"> {p.version}</span>}</span>
                  <Toggle on={p.enabled} onChange={(v) => toggle(p, v)} label={p.enabled ? `关掉「${p.name}」` : `打开「${p.name}」`} />
                </div>
                <div className="sk-d">{p.description || "（没有说明）"}</div>
                <div className="sk-f">
                  <Tag tone={tone}>{label}</Tag>
                  {p.skills.length > 0 && <Tag>{p.skills.length} 技能</Tag>}
                  {p.mcp.length > 0 && <Tag>{p.mcp.length} MCP</Tag>}
                  {p.hooks.length > 0 && <Tag>{p.hooks.length} hook</Tag>}
                </div>
              </div>
            );
          })}
          <button className="sk add" onClick={() => setInstalling(true)}>
            <span className="sk-plus"><Icon name="plus" size={17}/></span><span>安装一个插件</span><span className="dim">文件夹、.zip 或 GitHub 地址</span>
          </button>
        </CardGrid>
      )}
      <div className="src">插件放在 ~/.loop/plugins。它带的技能直接出现在「技能」里；MCP 出现在「MCP」里、hook 出现在「Hook」里，跟着插件一起开关。</div>
      {cur && (
        <Drawer icon="⬡" title={cur.name} sub={`${cur.version ? `版本 ${cur.version} · ` : ""}${cur.enabled ? "开着" : "关着"}`} width={560} onClose={() => setDetail(null)}
          foot={<>
            <Toggle on={cur.enabled} onChange={(v) => toggle(cur, v)} label={cur.enabled ? "关掉" : "打开"} />
            <span className="dim" style={{ fontSize: "var(--text-sm)" }}>{cur.enabled ? "已开启" : "已关闭"}</span>
            <span className="sp" />
            <button className="btn danger" onClick={async () => { await act(() => loop.pluginRemove(cur.id), `卸载了「${cur.name}」`); setDetail(null); }}>卸载</button>
          </>}>
          {cur.description && <div className="kdr-p">{cur.description}</div>}
          {cur.needsApproval && !cur.approvedAt && (
            <div className="kdr-sec">
              <div className="inst-warn"><Icon name="warning" size={14}/> 这个插件带了要在你电脑上运行的程序（下面标出的 MCP 和 hook），还没有你的同意，所以不会运行。它们能读写你的文件、联网，只允许你信任的来源。</div>
              <button className="btn pri" style={{ marginTop: 10 }} onClick={() => act(async () => { await loop.pluginApprove(cur.id); if (cur.id === "sma" && cur.enabled && ctx.sma.desktop) await loop.smaEnvCheck(); }, "已允许运行")}>我看过了，允许运行</button>
            </div>
          )}
          {cur.skills.length > 0 && <div className="kdr-sec"><h4 className="h4">技能（{cur.skills.length}）</h4>{cur.skills.map((k) => <div key={k.id} className="plg-row"><b>{k.name}</b><span className="dim">{k.description}</span></div>)}</div>}
          {cur.mcp.length > 0 && <div className="kdr-sec"><h4 className="h4">MCP（{cur.mcp.length}）· 会运行</h4>{cur.mcp.map((m) => <div key={m.name} className="plg-row"><b>{m.name}</b><span className="mono kdr-path">{m.commandLine}</span></div>)}</div>}
          {cur.hooks.length > 0 && <div className="kdr-sec"><h4 className="h4">Hook（{cur.hooks.length}）· 会运行</h4>{cur.hooks.map((h) => <div key={h.id} className="plg-row"><b>{h.event}{h.matcher ? `（${h.matcher}）` : ""}</b><span className="mono kdr-path">{h.command}</span></div>)}{cur.skippedHooks > 0 && <div className="dim inst-m">另有 {cur.skippedHooks} 条 hook Loop 用不了，已忽略。</div>}</div>}
          <div className="kdr-sec">
            <h4 className="h4">使用范围</h4>
            <div className="mcp-scope"><span>对话</span><Toggle on={cur.chat} onChange={(v) => act(() => loop.pluginSetChat(cur.id, v))} label="在对话里使用它的 MCP 和 hook" /></div>
            <div className="mcp-scope"><span>手机任务（交代的事）</span><Toggle on={cur.errand} onChange={(v) => act(() => loop.pluginSetErrand(cur.id, v))} label="在手机任务里使用它的 MCP" /></div>
            {cur.errand && <div className="inst-warn">手机任务是 Loop 自己在手机上跑的，没人在旁边点允许：它的 MCP 里，只读的工具直接用；会写入或执行的，只有你选过「始终允许」的才会执行，其余一律拒绝。（hook 不在手机任务里运行。）</div>}
          </div>
        </Drawer>
      )}
      {installing && <InstallSheet ctx={ctx} title="安装插件" onClose={() => setInstalling(false)} onDone={() => { setInstalling(false); load(); }} />}
      {importing && <ImportSheet ctx={ctx} kinds={["plugin"]} onClose={() => setImporting(false)} onDone={() => { setImporting(false); load(); }} />}
    </>
  );
}
