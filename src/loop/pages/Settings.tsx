import { useEffect, useState } from "react";
import type { Ctx } from "../LoopApp";
import { General } from "./settings/General";
import { Skills } from "./settings/Skills";
import { Mcp } from "./settings/Mcp";
import { Plugins } from "./settings/Plugins";
import { Hooks } from "./settings/Hooks";
import { Env } from "./settings/Env";
import { Mobile } from "./settings/Mobile";
import { Update } from "./settings/Update";
import { Boundaries } from "./settings/Boundaries";

/** The sections of 设置, in order. New kinds of things (MCP, 插件, Hook) get their own entry here. */
const TABS = [
  { id: "general", label: "模型", icon: "◧" },
  { id: "skills", label: "技能", icon: "✦" },
  { id: "mcp", label: "MCP", icon: "◈" },
  { id: "plugins", label: "插件", icon: "⬡" },
  { id: "hooks", label: "Hook", icon: "⚑" },
  { id: "mobile", label: "手机 App", icon: "▤" },
  { id: "env", label: "环境与云机", icon: "▣" },
  { id: "bounds", label: "边界", icon: "⊘" },
  { id: "update", label: "更新", icon: "↻" },
] as const;
type TabId = (typeof TABS)[number]["id"];
const KEY = "loop-set-tab";
const valid = (t?: string | null): t is TabId => TABS.some((x) => x.id === t);

/**
 * 设置: a list of sections on the left, the chosen one filling the rest. Models, cloud-phone keys,
 * adb and updates are all saved in ~/.loop/settings.json; the model process picks changes up on
 * its next call. `tab` opens a section directly (e.g. 技能 from the chat's「/」menu).
 */
export function Settings({ ctx, tab }: { ctx: Ctx; tab?: string }) {
  const [cur, setCur] = useState<TabId>(() => (valid(tab) ? tab : valid(localStorage.getItem(KEY)) ? (localStorage.getItem(KEY) as TabId) : "general"));
  useEffect(() => { if (valid(tab)) setCur(tab); }, [tab]);
  const pick = (t: TabId) => { setCur(t); localStorage.setItem(KEY, t); };
  return (
    <div className="set">
      <nav className="set-nav" aria-label="设置分类">
        <h1 className="h1">设置</h1>
        {TABS.map((t) => (
          <button key={t.id} className={cur === t.id ? "on" : ""} aria-current={cur === t.id ? "page" : undefined} onClick={() => pick(t.id)}>
            <span className="set-ni" aria-hidden>{t.icon}</span>{t.label}
          </button>
        ))}
      </nav>
      <div className="set-main">
        {cur === "general" && <General ctx={ctx} />}
        {cur === "skills" && <Skills ctx={ctx} />}
        {cur === "mcp" && <Mcp ctx={ctx} />}
        {cur === "plugins" && <Plugins ctx={ctx} />}
        {cur === "hooks" && <Hooks ctx={ctx} />}
        {cur === "mobile" && <Mobile ctx={ctx} />}
        {cur === "env" && <Env ctx={ctx} />}
        {cur === "bounds" && <Boundaries ctx={ctx} />}
        {cur === "update" && <Update ctx={ctx} />}
      </div>
    </div>
  );
}
