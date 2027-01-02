import {useViewState} from "../../../spaces/sdk";
import { useEffect, useState } from "react";
import type { Ctx, Nav } from "../LoopApp";
import { Billing } from "./Billing";
import { Cleanup } from "./settings/Cleanup";
import { getTransport, tauriTransport } from "../transport";
import { DiagnosticCard } from "./settings/DiagnosticCard";
import { ExperienceCard } from "./settings/ExperienceCard";
import { General } from "./settings/General";
import { Sounds } from "./settings/Sounds";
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
import { changeUserAvatar, useAccount, userAvatarSrc, UserAvatar } from "../ui/Account";
import { SectionHead, Toggle } from "../ui/kit";
import { setDeveloperMode, useDeveloperMode } from "../ui/developerMode";
import { WorkspaceMigration } from "./settings/WorkspaceMigration";
import { LearningFeedbackSettings } from "./settings/LearningFeedbackSettings";

/** The sections of 设置, grouped by the decision the user is making. */
const TABS = [
  { id: "home", label: "个人与界面", icon: "home", group: "账户与界面" },
  { id: "sounds", label: "提示音", icon: "soundOn", group: "账户与界面" },
  { id: "billing", label: "账号与用量", icon: "billing", group: "账户与界面" },
  { id: "general", label: "模型与连接", icon: "model", group: "AI 工作区" },
  { id: "skills", label: "技能", icon: "skills", group: "AI 工作区" },
  { id: "mobile", label: "手机遥控与配对", icon: "mobile", group: "手机与服务" },
  { id: "env", label: "设备与云机", icon: "devices", group: "手机与服务" },
  { id: "feishu", label: "飞书收录", icon: "link", group: "手机与服务" },
  { id: "about", label: "关于 LOOP", icon: "info", group: "维护" },
  { id:"diagnostics", label:"运行环境与诊断", icon:"devices", group:"开发者" },
  { id: "mcp", label: "MCP 服务", icon: "mcp", group: "开发者" },
  { id: "plugins", label: "插件", icon: "plugin", group: "开发者" },
  { id: "hooks", label: "Hooks", icon: "hook", group: "开发者" },
  { id: "feedback", label: "反馈与诊断", icon: "database", group: "开发者" },
  { id: "cleanup", label: "记录清理", icon: "database", group: "开发者" },
  { id: "migration", label: "迁移工作区", icon: "database", group: "开发者" },
] as const;
type TabId = (typeof TABS)[number]["id"];
const KEY = "loop-set-tab";
const DEVELOPER_TABS = new Set<TabId>(["diagnostics", "mcp", "plugins", "hooks", "feedback", "cleanup", "migration"]);
const visible = (id: TabId) => (id !== "cleanup" || getTransport() === tauriTransport) && (id !== "migration" || getTransport() === tauriTransport);
const valid = (t?: string | null): t is TabId => TABS.some((x) => x.id === t && visible(x.id));
const NAV_GROUPS = ["账户与界面", "AI 工作区", "手机与服务", "维护", "开发者"] as const;

/**
 * 设置: a list of sections on the left, the chosen one filling the rest. Models, cloud-phone keys,
 * adb and updates are all saved in ~/.loop/settings.json; the model process picks changes up on
 * its next call. `tab` opens a section directly (e.g. 技能 from the chat's「/」menu).
 */
export function Settings({ ctx, nav }: { ctx: Ctx; nav: Nav }) {
  const { tab } = nav;
  const developerMode = useDeveloperMode();
  const tabVisible = (id: TabId) => visible(id) && (developerMode || !DEVELOPER_TABS.has(id));
  const initialTab = valid(tab) && tabVisible(tab) ? tab : valid(localStorage.getItem(KEY)) && tabVisible(localStorage.getItem(KEY) as TabId) ? localStorage.getItem(KEY) as TabId : "home";
  const [cur, setCur] = useViewState<TabId>("settings", initialTab);
  const [reviewSkills, setReviewSkills] = useState(false);
  const [idleCount, setIdleCount] = useState(0);
  const account = useAccount();
  const [avatarVersion, setAvatarVersion] = useState(0);
  useEffect(() => {
    if (!tabVisible(cur)) {
      setCur("home");
      localStorage.setItem(KEY, "home");
    }
  }, [cur, developerMode]);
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
  const entry = (t: typeof TABS[number]) => (
    <button key={t.id} className={cur === t.id ? "on" : ""} aria-current={cur === t.id ? "page" : undefined} onClick={() => pick(t.id)}>
      <span className="set-ni" aria-hidden><Icon name={t.icon as IconName} size={17} /></span>{t.label}
    </button>
  );
  return (
    <div className="set">
      <nav className="set-nav" aria-label="设置分类">
        <h1 className="h1">设置</h1>
        {NAV_GROUPS.map(group => {
          const items = TABS.filter(t => t.group === group && tabVisible(t.id));
          if (!items.length) return null;
          const groupId = `settings-group-${group.replace(/\s+/g, "-")}`;
          return <section className="set-group" key={group} aria-labelledby={groupId}>
            <h2 id={groupId}>{group}</h2>
            {items.map(entry)}
          </section>;
        })}
      </nav>
      <div className="set-main" key={cur}>
        {cur === "home" && <>
          <SectionHead title="个人与界面" />
          <section className="card set-card user-profile-card" aria-labelledby="user-profile-title">
            <h3 className="h4" id="user-profile-title">个人资料</h3>
            <div className="user-profile-row">
              <label className="user-avatar-pick" title="更换头像">
                <UserAvatar key={avatarVersion} size={64} label={account?.displayName || account?.username || "你"} />
                <span><Icon name="upload" size={14} />更换头像</span>
                <input hidden type="file" accept="image/png,image/webp,image/jpeg" onChange={e => {
                  const file = e.target.files?.[0];
                  if (file) void changeUserAvatar(file).then(() => setAvatarVersion(v => v + 1)).catch(() => ctx.toast("头像保存失败", true));
                  e.target.value = "";
                }} />
              </label>
              <div className="user-profile-copy">
                <b>{account?.displayName || account?.username || "本机用户"}</b>
                <small>这个头像用于对话中的“你”和顶栏入口，只保存在本机。</small>
                {userAvatarSrc() && <button className="plain" onClick={() => void changeUserAvatar().then(() => setAvatarVersion(v => v + 1))}>恢复默认头像</button>}
              </div>
            </div>
          </section>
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
          <section className="card set-card" aria-labelledby="developer-mode-title">
            <h3 className="h4" id="developer-mode-title">开发者模式</h3>
            <div className="set-preference">
              <div>显示技术信息<small>开启后可在任务和错误提示中查看原始执行信息，仅保存在这台电脑。</small></div>
              <Toggle label="开发者模式" on={developerMode} onChange={setDeveloperMode} />
            </div>
          </section>
          <ExperienceCard />
          {idleCount > 0 && <div className="sk-reminder">
            <Icon name="skills" size={17} />
            <span>{idleCount} 个已开启的技能连续 30 天未调用</span>
            <button className="btn sm" onClick={() => pick("skills", true)}>查看并整理</button>
          </div>}
        </>}
        {cur === "diagnostics" && <><CodexRuntime /><DiagnosticCard /></>}
        {cur === "sounds" && <Sounds />}
        {cur === "billing" && <Billing ctx={ctx} />}
        {cur === "feishu" && <Feishu ctx={ctx} />}
        {cur === "general" && <General ctx={ctx} />}
        {cur === "skills" && <Skills ctx={ctx} review={reviewSkills} />}
        {cur === "mcp" && <Mcp ctx={ctx} />}
        {cur === "plugins" && <Plugins ctx={ctx} />}
        {cur === "hooks" && <Hooks ctx={ctx} />}
        {cur === "feedback" && <><SectionHead title="反馈与诊断" sub="仅供开发者排查手机任务和反馈同步问题" /><LearningFeedbackSettings /></>}
        {cur === "mobile" && <Mobile ctx={ctx} />}
        {cur === "env" && <Env ctx={ctx} onManagePlugins={() => pick("plugins")} />}
        {cur === "cleanup" && <Cleanup />}
        {cur === "about" && <About ctx={ctx} />}
        {cur === "migration" && <WorkspaceMigration ctx={ctx} />}
      </div>
    </div>
  );
}
