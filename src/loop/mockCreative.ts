import type { Idea } from "../../spaces/sdk";

let ideas: Idea[] = [
  ["x.com", "先给结果，再讲故事。把 30 天的变化放到开场的 3 秒里。"],
  ["xiaohongshu.com", "用一张长图讲清品牌是怎么诞生的"],
  ["instagram.com", "海报里的重复线条很适合做系列封面，试一下不同的节奏。"],
  ["youtu.be", "从一个很小的生活瞬间开始采访。"],
  ["pinterest.com", "两种色彩就够了，留白是重点。"],
  ["douyin.com", "这个转场把前后的动作对齐了，下一次拍产品演示可以借鉴。"],
  ["x.com", "用一个反问开头，评论区就是下一条内容的选题库。"],
  ["behance.net", "年度视觉笔记 · 形状与留白"],
].map(([host, note], i) => ({
  id: i + 1,
  note,
  links: ["https://" + host + "/"],
  favorite: i === 1,
  createdAt: Date.now() - i * 86400000,
  cover: null,
  feishu: i % 3 !== 2,
}));
const blank = {
  app: "",
  history: false,
  bound: false,
  authorized: false,
  code: "",
  connected: false,
  error: "",
  warning: "",
  scan: { active: false, qr: "", error: "" },
};
let feishu = { ...blank };
export const mockCreative = {
  creative_items({ action, id, value = "" }: { action: string; id?: number; value?: string }) {
    const links = value.match(/https?:\/\/[^\s]+/g) ?? [];
    if (action === "add")
      ideas = [
        {
          id: Date.now(),
          createdAt: Date.now(),
          note: links.reduce((s, l) => s.replace(l, ""), value).trim(),
          links,
          cover: null,
          feishu: false,
          favorite: false,
        },
        ...ideas,
      ];
    if (action === "remove") ideas = ideas.filter((i) => i.id !== id);
    if (action === "cover")
      return (ideas = ideas.map((i) => (i.id === id ? { ...i, cover: value || null, customCover: !!value } : i)));
    return (ideas = ideas.map((i) =>
      i.id === id ? { ...i, [action]: action === "favorite" ? value === "true" : value } : i,
    ));
  },
  creative_feishu({ action, app, history }: { action: string; app: string; history: boolean }) {
    if (action === "scan")
      feishu = {
        ...feishu,
        scan: { active: false, qr: "", error: "当前为演示模式，请在 Loop 桌面端扫码连接飞书。" },
      };
    if (action === "connect") feishu = { ...blank, app, history, connected: true, code: "LOOP-12345678" };
    if (action === "disconnect") feishu = { ...blank };
    return feishu;
  },
};
