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
  brand: "feishu",
  label: "",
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
let nextBot = 1;
let feishu = [{ ...blank, id: String(nextBot) }];
export const mockCreative = {
  creative_stage({images}:{images:string[]}) { return images.map((_,n)=>"/mock/引用-"+(n+1)+".jpg"); },
  creative_video({request}:{request:{action:string}}) {
    if(request.action==="list")return {ready:true,setup:"",jobs:[]};
    throw Error("请在桌面端添加和识别视频");
  },
  creative_read() {
    return {
      content: { kind: "示例预览", title: "创意阅读", author: "", blocks: [{kind: "unstyled", text: "在桌面端打开收录的链接，即可在这里阅读公开内容。"}], truncated: false },
      quote: null, total: 0,
    };
  },
  creative_translate() { throw Error("演示模式不调用模型，请在桌面端使用翻译。"); },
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
  creative_feishu({ action, bot, app, history, label }: {
    action: string; bot?: string; app: string; history: boolean; label: string;
  }) {
    const item = feishu.find(b => b.id === bot);
    if (item) {
      if (action === "scan") item.scan = {
        active: false, qr: "", error: "当前为演示模式，请在 Loop 桌面端扫码连接飞书。",
      };
      if (action === "connect" || action === "connectLark") {
        if (feishu.some(b => b.id !== bot && b.app === app.trim())) throw Error("这个机器人已连接，请选择其他机器人。");
        if (!item.app) feishu.push({ ...blank, id: String(++nextBot) });
        Object.assign(item, { brand: action === "connectLark" ? "lark" : "feishu", app: app.trim(), history, connected: true, code: "LOOP-12345678", scan: blank.scan });
      }
      if (action === "rename") item.label = label;
      if (action === "disconnect") feishu = feishu.filter(b => b.id !== bot);
    }
    return structuredClone(feishu);
  },
};
