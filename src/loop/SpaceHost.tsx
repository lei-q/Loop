import React, { lazy, Suspense } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import type { SpaceManifest, SpaceProps } from "../../spaces/sdk";
import type { Ctx } from "./LoopApp";
import { loop, type AccountView } from "./api";
import { platformName } from "./ui/Platform";
import { select } from "./pages/chatStore";

const entries = import.meta.glob<{ default: React.ComponentType<SpaceProps> }>("../../spaces/*/index.tsx");
const manifests = import.meta.glob<SpaceManifest>("../../spaces/*/space.json", { eager: true, import: "default" });
const modules = new Map(Object.values(manifests).map(m => [m.id, {
  manifest: m, Page: lazy(entries[`../../spaces/${m.id}/index.tsx`]),
}]));

// 原先独立空间的隐藏标记只迁移一次；此后所有空间共用宿主设置。
export async function spaceCatalog() {
  const { catalog, installed } = await loop.spaces();
  let visible = installed;
  for (const { id } of catalog) {
    const key = `loop.space.${id}.hidden`;
    if (localStorage.getItem(key)) {
      visible = await loop.setSpace(id, false);
      localStorage.removeItem(key);
    }
  }
  return {
    catalog: catalog.filter(s => modules.has(s.id)).map(s => ({ ...s, iconPath: modules.get(s.id)?.manifest.iconPath })),
    installed: visible.filter(id => modules.has(id)),
  };
}

const publish: Omit<NonNullable<SpaceProps["publish"]>, "openThread"> = {
  async pickMedia() {
    const files = await open({ multiple: true, filters: [{ name: "图片或视频", extensions: ["jpg", "jpeg", "png", "webp", "mp4", "mov"] }] });
    return files ?? [];
  },
  check: loop.checkPost,
  submit: loop.publishPost,
  async status({ threadId, taskId }) {
    const task = (await loop.errands(threadId)).find(t => t.id === taskId);
    if (!task) throw new Error("未找到任务，请在对话中核实");
    return { state: task.status, detail: task.error || task.result || task.question?.text || "" };
  },
};

class SpaceError extends React.Component<React.PropsWithChildren, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    return this.state.failed ? <p className="page">空间加载失败，请检查空间版本后重新打开。</p> : this.props.children;
  }
}

export function SpaceHost({ id, ctx, accounts, tab, tick }: {
  id: string; ctx: Ctx; accounts: AccountView[]; tab?: string; tick: number;
}) {
  const module = modules.get(id);
  if (!module) return <p className="page">此版本未包含该空间。</p>;
  const { Page, manifest } = module;
  const { capabilities } = manifest;
  const props: SpaceProps = { manifest, tab, revision: tick, toast: ctx.toast, refresh: ctx.refresh };
  if (capabilities.includes("devices")) props.devices = ctx.phones.map(({ id, name, region, running, next }) => ({ id, name, region, running, next }));
  if (capabilities.includes("analytics")) props.analytics = { live: loop.live, posts: loop.posts };
  if (capabilities.includes("calendar")) props.calendar = loop.calendar;
  if (capabilities.includes("comments")) props.comments = { send: loop.sendDraft, drop: loop.dropDraft };
  if (capabilities.includes("skills")) props.skills = { list: () => loop.skills(id), run: loop.runSkillNow };
  if (capabilities.includes("tasks")) props.tasks = { create: ctx.newTask };
  if (capabilities.includes("navigation")) props.navigation = {
    account: (id, tab) => ctx.go({ page: "acct", id, tab }), previewPhone: ctx.pip,
  };
  if (capabilities.includes("accounts")) {
    props.accounts = accounts.map(a => ({
      phoneId: a.phoneId, personaName: a.personaName, followers: a.followers, delta: a.delta,
      status: a.status, statusNote: a.statusNote, replyTrust: a.replyTrust,
      id: a.id, handle: a.handle, platform: a.platform, platformName: platformName(a.platform),
      phone: ctx.phones.find(p => p.id === a.phoneId)?.name ?? a.phoneId,
      blocked: ["bad", "paused"].includes(a.status) ? a.statusNote || "账号不可用" : "",
    }));
    props.addAccount = () => ctx.addAccount();
  }
  if (capabilities.includes("publish")) props.publish = {
    ...publish, openThread(thread) { select(thread); ctx.go({ page: "chat" }); },
  };
  return <SpaceError><Suspense fallback={<p className="page">正在打开空间…</p>}><Page {...props} /></Suspense></SpaceError>;
}
