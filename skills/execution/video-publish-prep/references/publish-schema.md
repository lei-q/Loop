# publish.json 规范（v1）

发布包 = 一个工程目录：`publish.json` + `成片.mp4` + `封面/` +（可选）`字幕.srt`、`成片-ig.mp4`。
`publish.json` 里所有文件路径都是**相对工程目录**的路径。

## 顶层

| 字段 | 类型 | 说明 |
|---|---|---|
| `schema` | string | 固定 `video-publish-prep/v1` |
| `id` | string | `<系列>-<序号>`，同一期唯一，产品用它防重 |
| `series` | string | 系列名 |
| `episode` | number | 序号 |
| `title` | string | 本期标题（md 一级标题 `｜` 后面的部分） |
| `scheduledAt` | string \| null | 建议发布时间，ISO 8601 带时区，如 `2026-11-20T18:00:00+08:00` |
| `generatedAt` | string | 生成时间 |
| `video` | object | 见下 |
| `covers` | object | `{ "3x4": 路径, "4x3": 路径, "16x9": 路径 }`，缺失为 null |
| `subtitles` | string \| null | 字幕路径 |
| `chapters` | array | `[{ "t": "00:00", "title": "开场" }]` |
| `platforms` | object | key 为平台 id，见下 |

### video

```json
{ "path": "成片.mp4", "durationSec": 612.4, "width": 1920, "height": 1080,
  "orientation": "landscape", "sizeBytes": 123456789, "faststart": true }
```

## platforms

每个平台对象都可以带 `"skip": "原因"`，有 skip 时产品应忽略该平台。
`cover` 字段是 `covers` 里的 key，告诉产品这个平台用哪张封面。

| 平台 id | 字段 |
|---|---|
| `bilibili` | `title` `desc` `tags[]` `cover:"4x3"` |
| `xiaohongshu` | `title` `body` `topics[]` `cover:"3x4"` |
| `douyin` | `title` `body` `topics[]` `cover:"3x4"` |
| `channels`（视频号） | `shortTitle` `desc` `topics[]` `cover:"3x4"` |
| `youtube` | `title` `desc` `tags[]` `cover:"16x9"` |
| `x` | `text` |
| `instagram` | `caption` `video`（默认 `成片.mp4`，有 `成片-ig.mp4` 时用它）`cover:"16x9"` |
| `threads` | `text` `topic`（可为 null） |

`tags[]` / `topics[]` 不带 `#`，第一个是账号名。正文 `body` / `desc` 末尾的 `#话题` 行已拆到 `topics[]` 里，产品需要时自行拼回。

## 示例

```json
{
  "schema": "video-publish-prep/v1",
  "id": "AI工作流-12",
  "series": "AI工作流",
  "episode": 12,
  "title": "用 Agent 管理我的发布流程",
  "scheduledAt": "2026-11-20T18:00:00+08:00",
  "video": { "path": "成片.mp4", "durationSec": 612.4, "width": 1920, "height": 1080, "orientation": "landscape", "sizeBytes": 123456789, "faststart": true },
  "covers": { "3x4": "封面/cover-3x4.png", "4x3": "封面/cover-4x3.png", "16x9": "封面/cover-16x9.jpg" },
  "subtitles": null,
  "chapters": [{ "t": "00:00", "title": "开场" }],
  "platforms": {
    "xiaohongshu": { "title": "……", "body": "……", "topics": ["账号名", "AI"], "cover": "3x4" },
    "x": { "skip": "这期不发" }
  }
}
```

## 交付接口（`delivery.mode = "http"` 时）

> 【待填】产品接口确定后补全这一节：endpoint、鉴权、上传方式（multipart 一次传 / 先传文件再提交 json）、返回值和幂等键。
> 建议约定：以 `id` 作为幂等键，重复提交同一 `id` 只更新文案不重复建任务。

在接口确定前，用 `folder` 模式：工程目录放在产品监听的 `rootPath` 下即视为交付。
