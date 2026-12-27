import {useViewState} from "../../../spaces/sdk";
import { useEffect, useState } from "react";
import type { Ctx, Nav } from "../LoopApp";
import { Billing } from "./Billing";
import { Cleanup } from "./settings/Cleanup";
import { getTransport, tauriTransport } from "../transport";
import { DiagnosticCard } from "./settings/DiagnosticCard";
import { ExperienceCard } from "./settings/ExperienceCard";
import { General } from "./settings/General";
import { CodexRuntime } from "../ui/CodexRuntime";
import { Skills } from "./settings/Skills";
import { needsReview } from "./settings/skillUsage";
import { loop } from "../api";
import { Mcp } from "./settings/Mcp";
import { Plugins } from "./settings/Plugins";
import { Hooks } from "./settings/Hooks";
import { Env } from "./settings/Env";
import { Mobile } from "./settings/Mobile";
import { Feishu } from "./settings/Feishu";
import { About } from "./settings/About";
import { Icon, type IconName } from "../ui/icons";
import { SectionHead, Toggle } from "../ui/kit";

/** The sections of 设置, in order. New kinds of things (MCP, 插件, Hook) get their own entry here. */
const TABS = [
  { id: "home", label: "常用设置", icon: "home" },
  { id: "billing", label: "账单与用量", icon: "billing" },
  { id: "general", label: "自定义模型", icon: "model" },
  { id: "skills", label: "技能", icon: "skills" },
  { id: "mcp", label: "MCP", icon: "mcp" },
  { id: "plugins", label: "插件", icon: "plugin" },
  { id: "hooks", label: "Hook", icon: "hook" },
  { id: "mobile", label: "手机遥控与配对", icon: "mobile" },
  { id: "feishu", label: "飞书收录", icon: "link" },
  { id: "env", label: "设备与云机", icon: "devices" },
  { id: "cleanup", label: "记录清理", icon: "database" },
  { id: "about", label: "关于", icon: "info" },
] as const;
type TabId = (typeof TABS)[number]["id"];
const KEY = "loop-set-tab";
const visible = (id: TabId) => id !== "cleanup" || getTransport() === tauriTransport;
const valid = (t?: string | null): t is TabId => TABS.some((x) => x.id === t && visible(x.id));

/**
 * 设置: a list of sections on the left, the chosen one filling the rest. Models, cloud-phone keys,
 * adb and updates are all saved in ~/.loop/settings.json; the model process picks changes up on
 * its next call. `tab` opens a section directly (e.g. 技能 from the chat's「/」menu).
 */
export function Settings({ ctx, nav }: { ctx: Ctx; nav: Nav }) {
  const { tab } = nav;
  const [cur, setCur] = useViewState<TabId>("settings",(valid(tab) ? tab : valid(localStorage.getItem(KEY)) ? (localStorage.getItem(KEY) as TabId) : "home"));
  const [reviewSkills, setReviewSkills] = useState(false);
  const [idleCount, setIdleCount] = useState(0);
  useEffect(() => {
    if (cur !== "home") return;
    let active = true;
    setIdleCount(0);
    loop.skillsAll(true).then(list => {
      if (active) setIdleCount(list.filter(needsReview).length);
    }).catch(() => {});
    return () => { active = false; };
  }, [cur]);
  const pick = (t: TabId, review = false) => { setReviewSkills(review); setCur(t); localStorage.setItem(KEY, t); };
  const advanced = ["general","skills","mcp","plugins","hooks"];
  const entry = (t: typeof TABS[number]) => (
    <button key={t.id} className={cur === t.id ? "on" : ""} aria-current={cur === t.id ? "page" : undefined} onClick={() => pick(t.id)}>
      <span className="set-ni" aria-hidden><Icon name={t.icon as IconName} size={17} /></span>{t.label}
    </button>
  );
  return (
    <div className="set">
      <nav className="set-nav" aria-label="设置分类">
        <h1 className="h1">设置</h1>
        {TABS.filter(t=>visible(t.id) && !advanced.includes(t.id)).map(entry)}
        <details key={String(advanced.includes(cur))} open={advanced.includes(cur)} className="set-more">
          <summary>高级设置</summary>
          {TABS.filter(t=>advanced.includes(t.id)).map(entry)}
        </details>
      </nav>
      <div className="set-main" key={cur}>
        {cur === "home" && <>
          <SectionHead title="常用设置" />
          <CodexRuntime />
          <ExperienceCard />
          <DiagnosticCard />
          {idleCount > 0 && <div className="sk-reminder">
            <Icon name="skills" size={17} />
            <span>{idleCount} 个已开启的技能连续 30 天未调用</span>
            <button className="btn sm" onClick={() => pick("skills", true)}>查看并整理</button>
          </div>}
          <section className="card set-card" aria-labelledby="appearance-title">
            <h3 className="h4" id="appearance-title">界面</h3>
            <div className="set-preference">
              <span>主题</span>
              <div className="seg" role="group" aria-label="主题">
                {(["light", "dark"] as const).map((theme) => (
                  <button key={theme} className={ctx.theme === theme ? "on" : ""} aria-pressed={ctx.theme === theme} onClick={() => ctx.setTheme(theme)}>
                    {theme === "light" ? "浅色" : "深色"}
                  </button>
                ))}
              </div>
            </div>
            <div className="set-preference">
              <div>图标侧边栏<small>收窄左侧导航，只保留图标和待办数量</small></div>
              <Toggle label="图标侧边栏" on={ctx.railCompact} onChange={ctx.setRailCompact} />
            </div>
            <div className="set-preference">
              <div>手机画面<small>浮窗拖到屏幕边缘会自动隐藏，悬停展开，拖出解除吸附。接管时保持展开。点击左上角 Loop 可切换桌面形态。</small></div>
              <div className="seg" role="group" aria-label="手机画面显示方式">
                {(["floating", "embedded"] as const).map((display) => (
                  <button key={display} className={ctx.phoneDisplay === display ? "on" : ""} aria-pressed={ctx.phoneDisplay === display} onClick={() => ctx.setPhoneDisplay(display)}>
                    {display === "floating" ? "浮动窗口" : "嵌入右侧"}
                  </button>
                ))}
              </div>
            </div>
          </section>
        </>}
        {cur === "billing" && <Billing ctx={ctx} />}
        {cur === "feishu" && <Feishu ctx={ctx} />}
        {cur === "general" && <General ctx={ctx} />}
        {cur === "skills" && <Skills ctx={ctx} review={reviewSkills} />}
        {cur === "mcp" && <Mcp ctx={ctx} />}
        {cur === "plugins" && <Plugins ctx={ctx} />}
        {cur === "hooks" && <Hooks ctx={ctx} />}
        {cur === "mobile" && <Mobile ctx={ctx} />}
        {cur === "env" && <Env ctx={ctx} onManagePlugins={() => pick("plugins")} />}
        {cur === "cleanup" && <Cleanup />}
        {cur === "about" && <About ctx={ctx} />}
      </div>
    </div>
  );
}
