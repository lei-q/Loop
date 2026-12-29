export type Draft = { title: string; body: string; tags: string; files: string[]; cover?: string };
// Preserve every sentence and image. A short-form destination gets a warning, never silent truncation.
export function adaptDraft(source: Draft, platform: string): Draft {
  const d = { ...source, files: [...source.files] };
  if (["x", "threads", "instagram", "tiktok", "douyin", "channels", "wechat", "kuaishou"].includes(platform)) {
    d.body = [d.title.trim(), d.body.trim()].filter(Boolean).join(platform === "x" ? "\n" : "\n\n");
    d.title = "";
  }
  if (["xhs", "instagram", "tiktok", "douyin"].includes(platform) && d.tags.trim()) {
    d.tags = Array.from(
      new Set(
        d.tags
          .split(/[\s,，]+/)
          .filter(Boolean)
          .map((t) => (t.startsWith("#") ? t : "#" + t)),
      ),
    ).join(" ");
  }
  return d;
}
export function platformWarning(d:Draft,platform:string) {
  const count=Array.from([d.body.trim(),d.tags.trim()].filter(Boolean).join("\n\n")).length;
  if(!d.body.trim())return "请补充正文";
  if (platform==="x" && count>280) return "正文约 "+count+" 字，请核对长文权限或手动精简";
  if (platform==="xhs" && Array.from(d.title).length>20) return "标题 "+Array.from(d.title).length+" 字，建议不超过 20 字";
  if (platform==="xhs" && count>1000) return "正文含话题 "+count+" 字，建议不超过 1000 字";
  if (["youtube","bilibili"].includes(platform) && !d.files.some(f=>/\.(mp4|mov|webm)$/i.test(f)))
    return (d.files.length?"当前为图片":"未添加视频")+"，请核对视频投稿形式";
  if (platform==="instagram" && !d.files.length) return "请添加图片或视频";
  return "";
}
export function adaptNote(d: Draft, platform: string) {
  const warning=platformWarning(d,platform);
  if(warning) return warning;
  return ["x", "threads", "instagram", "tiktok", "douyin", "channels", "wechat", "kuaishou"].includes(platform)
    ? "标题已并入正文 · 请核对分段和话题"
    : "标题单独显示 · 请核对标题和话题";
}
