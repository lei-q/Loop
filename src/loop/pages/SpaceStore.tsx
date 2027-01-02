import { useState } from "react";
import type { Ctx, Nav } from "../LoopApp";
import { loop, type SpaceDef } from "../api";
import { Sheet } from "../ui/Sheet";
import { Icon, type IconName } from "../ui/icons";
import "./space-store.css";
import { activeMeeting } from "../meetingBridge";
import { UserError } from "../ui/developerMode";

type Scene = [label: string, tab: string, icon: IconName];
const guides: Record<string, { intro: string; scenes: Scene[]; removal?: string }> = {
  meeting: {
    intro: "录下会议，核对原话，跟进决定和待办",
    scenes: [["新建会议", "new", "plus"], ["会议记录", "list", "folder"], ["跨会议复盘", "review", "clock"]],
    removal: "移除后仍保留本机的录音、文字稿和纪要。",
  },
  aigc: {
    intro: "把素材、生成过程和成品放在同一张画布上",
    scenes: [["打开画布", "canvas", "image"], ["从电脑导入素材", "import", "folder"], ["生成图片、视频或配音", "generate", "spark"]],
    removal: "画布和素材保留在本机。移除空间不会取消已提交的生成任务。",
  },
  business: {
    intro: "从一句回复，到下一次跟进",
    scenes: [["查看会话与回复草稿", "chat", "chat"], ["了解客户关系变化", "map", "account"], ["安排今天的跟进", "today", "clock"]],
  },
  ops: {
    intro: "找出哪些账号、哪些内容值得投入",
    scenes: [["横向对比账号表现", "accounts", "account"], ["监测数据变化", "monitor", "database"], ["查看运营日历", "plan", "clock"]],
    removal: "持续复盘和计划内待采集任务会暂停。单独授权的日程仍在「今天」管理。",
  },
  creative: {
    intro: "把随手存下的灵感变成新选题",
    scenes: [["收录链接或想法", "new", "plus"], ["从创意橱窗组合素材", "gallery", "image"], ["回看精选灵感", "favorites", "spark"]],
    removal: "飞书仍会继续收录。可在「设置 → 飞书收录」断开连接。",
  },
  broadcast: {
    intro: "一篇原稿，为不同平台分别改写",
    scenes: [["准备原稿与素材", "compose", "edit"], ["继续编辑草稿", "drafts", "folder"], ["核对发布结果", "log", "check"]],
    removal: "已提交的发布仍在「今天」管理。",
  },
};

export function SpaceStore({ ctx, resume, installed, catalog, onChange, onClose }: {
  ctx: Ctx; installed: string[]; catalog: SpaceDef[]; resume?: Nav; onChange: (l: string[], resume?: Nav) => void; onClose: () => void;
}) {
  const [busy, wait] = useState("");
  const [removing, remove] = useState("");
  const [error, fail] = useState("");
  const list = catalog.filter(s => !resume?.id || s.id === resume.id);
  const change = async (s: SpaceDef, on: boolean) => {
    if (busy) return;
    if (!on && s.id === "recording" && document.querySelector(".main [data-recording-busy]")) {
      fail("请先暂停录制或完成当前操作，再移除录制空间。");
      return;
    }
    wait(s.id);
    fail("");
    try {
      if (!on && s.id === "meeting" && await activeMeeting()) throw Error("请先结束会议录音，再移除会议空间。");
      const ids = await loop.setSpace(s.id, on);
      onChange(ids, on ? resume : undefined);
      remove("");
      ctx.refresh();
      ctx.toast(on ? "已添加「" + s.name + "」到左侧栏" : "已移除「" + s.name + "」，数据已保留");
    } catch (e) {
      fail(String(e));
    } finally { wait(""); }
  };
  const enter = (s: SpaceDef, tab?: string) => {
    onClose();
    ctx.go(resume ?? { page: "space", id: s.id, tab });
  };
  return <Sheet icon={<Icon name="apps"/>} title={resume ? "添加空间" : "探索空间"}
    sub={resume ? "添加后继续刚才的操作" : "选择一件想做的事，直接开始"} width={resume ? 480 : 868}
    onClose={() => { if (!busy) onClose(); }}>
    {!list.length && <div className="dim">{resume ? "该空间暂不可用，请返回重新选择。" : "当前版本没有可添加的空间。"}</div>}
    <div className="space-gallery">
      {list.map(s => {
        const on = installed.includes(s.id);
        const guide = guides[s.id];
        const interactive = on && !resume;
        return <article className="space-tile" key={s.id} data-space={s.id} aria-label={s.name}>
          <header>
            <span className="space-symbol">
              <svg width="24" height="24" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
                {s.iconPath ? <path d={s.iconPath}/> : <circle cx="10" cy="10" r="6"/>}
              </svg>
            </span>
            <h3>{s.name}</h3>
            {on && !resume && <button className="plain" aria-label={"移除"+s.name} title="从左侧栏移除" disabled={!!busy}
              onClick={() => { remove(s.id); fail(""); }}><Icon name="trash" size={15}/></button>}
            {on ? <button className="btn" disabled={!!busy} onClick={() => enter(s)}>{resume ? "继续" : "打开"}</button>
              : <button className="btn pri" disabled={!s.available || !!busy} onClick={() => change(s, true)}>
                {!s.available ? "即将推出" : busy === s.id ? "添加中…" : resume ? "安装并继续" + (resume.tab === "accounts" ? "横向对比" : "") : "添加空间"}
              </button>}
          </header>
          <p>{guide?.intro ?? s.desc}</p>
          {removing === s.id ? <div className="space-remove" role="group" aria-label="确认移除">
            <strong>从左侧栏移除「{s.name}」？</strong>
            <span>账号、草稿和记录都会保留。{guide?.removal}</span>
            <div><button className="btn gh" disabled={!!busy} onClick={() => { remove(""); fail(""); }}>取消</button>
              <button className="btn" disabled={!!busy} onClick={() => change(s, false)}>{busy === s.id ? "移除中…" : "确认移除"}</button></div>
          </div> : <div className="space-scenes">
            {guide ? guide.scenes.map(([label, tab, icon]) => interactive
              ? <button key={tab} disabled={!!busy} onClick={() => enter(s, tab)}><Icon name={icon} size={16}/>{label}<Icon name="arrowRight" size={15}/></button>
              : <span key={tab}><Icon name={icon} size={16}/>{label}</span>)
              : s.features.map(f => <span key={f}>{f}</span>)}
          </div>}
        </article>;
      })}
    </div>
    {error && <div className="space-error" role="alert">空间操作失败，请重试。 <UserError error={error} /></div>}
  </Sheet>;
}
