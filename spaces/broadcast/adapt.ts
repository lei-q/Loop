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
export function adaptNote(d: Draft, platform: string) {
  if (platform === "x" && Array.from(d.body + d.tags).length > 280) return "长文请核对账号权限或手动精简";
  if (platform === "xhs" && (Array.from(d.title).length > 20 || Array.from(d.body + d.tags).length > 998))
    return "标题或正文较长，请微调后再发布";
  if (["youtube", "bilibili"].includes(platform) && !d.files.some((f) => /\.(mp4|mov)$/i.test(f)))
    return "请核对投稿形式和视频素材";
  return ["x", "threads", "instagram", "tiktok", "douyin", "channels", "wechat", "kuaishou"].includes(platform)
    ? "标题已并入正文 · 请核对分段和话题"
    : "标题单独显示 · 请核对标题和话题";
}
