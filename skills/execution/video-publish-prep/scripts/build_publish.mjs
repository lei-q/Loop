#!/usr/bin/env node
// 用法：node build_publish.mjs <工程目录> [发布素材.md]
// 解析发布素材 md → 读视频元数据 → 校验 → 写 publish.json（有 ❌ 时不写）
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(fs.readFileSync(path.join(here, '..', 'config.json'), 'utf8'));

const projDir = process.argv[2];
if (!projDir) { console.error('用法：node build_publish.mjs <工程目录> [发布素材.md]'); process.exit(2); }
const mdPath = process.argv[3] || path.join(projDir, '发布素材.md');

const errors = [], warns = [];
const err = (p, m) => errors.push(`❌ [${p}] ${m}`);
const warn = (p, m) => warns.push(`⚠️  [${p}] ${m}`);

// ---------- 解析 md ----------
const md = fs.readFileSync(mdPath, 'utf8').replace(/\r\n/g, '\n');
const lines = md.split('\n');

const h1 = (lines.find(l => /^#\s/.test(l)) || '').replace(/^#\s+/, '').trim();
const [headLeft, ...titleParts] = h1.split(/[｜|]/);
const series = headLeft.split(/\s*[·・]\s*/)[0].trim();
const title = titleParts.join('｜').trim() || headLeft.trim();

const meta = {};
for (const l of lines) {
  const m = l.match(/^>\s*([^：:]+)[：:]\s*(.*)$/);
  if (m && !(m[1].trim() in meta)) meta[m[1].trim()] = m[2].trim();
}
const episode = Number(meta['序号']);

const SECTION_MAP = {
  '章节': 'chapters', 'B站': 'bilibili', '小红书': 'xiaohongshu', '抖音': 'douyin',
  '视频号': 'channels', 'YouTube': 'youtube', 'X': 'x', 'Instagram': 'instagram', 'Threads': 'threads',
};
const sections = {};
let cur = null;
for (const l of lines) {
  const h = l.match(/^##\s+(.+?)\s*$/);
  if (h) {
    const name = h[1].replace(/^[一二三四五六七八九十]+[、.．]\s*/, '').replace(/\s*←.*$/, '').trim();
    cur = SECTION_MAP[name] || null;
    if (cur) sections[cur] = [];
    continue;
  }
  if (cur) sections[cur].push(l);
}

// 把一节拆成 { 字段名: 文本, _rest: 不属于任何字段的文本 }
function fields(secLines) {
  const out = { _rest: [] };
  let key = '_rest';
  for (const l of secLines) {
    const m = l.match(/^\*\*(.+?)[：:]\*\*\s*(.*)$/);
    if (m) { key = m[1].trim(); out[key] = m[2] ? [m[2]] : []; continue; }
    (out[key] ||= []).push(l);
  }
  for (const k of Object.keys(out)) out[k] = out[k].join('\n').trim();
  return out;
}
const stripNotes = s => s.split('\n').filter(l => !/^>\s/.test(l)).join('\n').trim();
// 末尾只含 #话题 的行拆出来
function splitTopics(text) {
  const ls = text.split('\n');
  const topics = [];
  while (ls.length && (/^\s*$/.test(ls.at(-1)) || /^\s*(#[^\s#]+\s*)+$/.test(ls.at(-1)))) {
    const l = ls.pop();
    topics.unshift(...[...l.matchAll(/#([^\s#]+)/g)].map(m => m[1]));
  }
  return { body: ls.join('\n').trim(), topics };
}
const parseTags = s => (s || '').split(/[#,，、\s]+/).map(t => t.trim()).filter(Boolean);

const platforms = {};
const has = id => sections[id] !== undefined;
if (has('bilibili')) { const f = fields(sections.bilibili); platforms.bilibili = { title: f['标题'] || '', desc: f['简介'] || '', tags: parseTags(f['标签']), cover: '4x3' }; }
if (has('xiaohongshu')) { const f = fields(sections.xiaohongshu); const s = splitTopics(f['正文'] || ''); platforms.xiaohongshu = { title: f['标题'] || '', body: s.body, topics: s.topics, cover: '3x4' }; }
if (has('douyin')) { const f = fields(sections.douyin); const s = splitTopics(f['正文'] || ''); platforms.douyin = { title: f['标题'] || '', body: s.body, topics: s.topics, cover: '3x4' }; }
if (has('channels')) { const f = fields(sections.channels); const s = splitTopics(f['描述'] || ''); platforms.channels = { shortTitle: f['短标题'] || '', desc: s.body, topics: s.topics, cover: '3x4' }; }
if (has('youtube')) { const f = fields(sections.youtube); platforms.youtube = { title: f['标题'] || '', desc: f['简介'] || '', tags: parseTags(f['标签']), cover: '16x9' }; }
if (has('x')) platforms.x = { text: stripNotes(sections.x.join('\n')) };
if (has('instagram')) platforms.instagram = { caption: stripNotes(sections.instagram.join('\n')), video: '成片.mp4', cover: '16x9' };
if (has('threads')) { const f = fields(sections.threads); platforms.threads = { text: stripNotes(f._rest), topic: (f['话题'] || '').replace(/^#/, '').trim() || null }; }

const chapters = (sections.chapters || []).map(l => l.match(/^\s*(\d{1,2}:\d{2}(?::\d{2})?)\s+(.+)$/)).filter(Boolean).map(m => ({ t: m[1], title: m[2].trim() }));

// 启用但缺节的平台 → skip；保留旧 publish.json 里的 skip
const outPath = path.join(projDir, 'publish.json');
const prev = fs.existsSync(outPath) ? JSON.parse(fs.readFileSync(outPath, 'utf8')) : null;
for (const id of config.platforms) {
  if (!platforms[id]) { platforms[id] = { skip: 'md 中无此节' }; warn(id, '发布素材 md 里没有这一节，已标记 skip'); }
  const prevSkip = prev?.platforms?.[id]?.skip;
  if (prevSkip && !platforms[id].skip) platforms[id].skip = prevSkip;
}
for (const id of Object.keys(platforms)) if (!config.platforms.includes(id)) delete platforms[id];
const active = id => platforms[id] && !platforms[id].skip;

// ---------- 视频 / 封面 ----------
const rel = p => path.join(projDir, p);
const videoRel = '成片.mp4';
const video = { path: videoRel, durationSec: null, width: null, height: null, orientation: null, sizeBytes: null, faststart: null };

function probe(file) {
  const j = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { encoding: 'utf8' }));
  const v = j.streams.find(s => s.codec_type === 'video');
  return { duration: Number(j.format.duration), width: v?.width, height: v?.height, hasVideo: !!v };
}
function isFaststart(file) {
  const fd = fs.openSync(file, 'r'); const size = BigInt(fs.fstatSync(fd).size);
  const buf = Buffer.alloc(16); let off = 0n; const order = [];
  try {
    while (off + 8n <= size) {
      fs.readSync(fd, buf, 0, 16, Number(off));
      let len = BigInt(buf.readUInt32BE(0)); const type = buf.toString('latin1', 4, 8);
      if (len === 1n) len = buf.readBigUInt64BE(8); else if (len === 0n) len = size - off;
      order.push(type);
      if (type === 'moov' || type === 'mdat') break;
      if (len < 8n) break; off += len;
    }
  } finally { fs.closeSync(fd); }
  const last = order.at(-1); // 循环在第一个 moov 或 mdat 处停下
  return last === 'moov' ? true : last === 'mdat' ? false : null;
}

if (!fs.existsSync(rel(videoRel))) err('video', `找不到 ${videoRel}`);
else {
  try {
    const p = probe(rel(videoRel));
    if (!p.hasVideo) err('video', '成片里没有视频流');
    Object.assign(video, { durationSec: Math.round(p.duration * 10) / 10, width: p.width, height: p.height,
      orientation: p.width > p.height ? 'landscape' : p.width < p.height ? 'portrait' : 'square' });
  } catch (e) { err('video', `ffprobe 失败：${e.message.split('\n')[0]}`); }
  video.sizeBytes = fs.statSync(rel(videoRel)).size;
  video.faststart = isFaststart(rel(videoRel));
  if (video.faststart === false) err('video', '没有 faststart（moov 在 mdat 后面），小红书会报「无视频流信息」。用 -movflags +faststart 重新封装');
}

if (active('instagram') && video.durationSec != null) {
  const tooBig = video.durationSec > 1200 || video.sizeBytes > 1024 ** 3;
  if (fs.existsSync(rel('成片-ig.mp4'))) platforms.instagram.video = '成片-ig.mp4';
  else if (tooBig) err('instagram', '成片超过 IG 限制（20 分钟 / 1GB），请转一版 成片-ig.mp4 放进工程目录，或给 instagram 加 skip');
}
if (active('threads') && video.durationSec > 300) err('threads', `视频 ${Math.round(video.durationSec)}s 超过 Threads 5 分钟上限，剪短或加 skip`);

const covers = {};
for (const [k, f] of [['3x4', '封面/cover-3x4.png'], ['4x3', '封面/cover-4x3.png'], ['16x9', '封面/cover-16x9.jpg']]) {
  const alt = f.replace(/\.(png|jpg)$/, m => (m === '.png' ? '.jpg' : '.png'));
  covers[k] = fs.existsSync(rel(f)) ? f : fs.existsSync(rel(alt)) ? alt : null;
}
for (const [id, p] of Object.entries(platforms)) if (active(id) && p.cover && !covers[p.cover]) err(id, `缺封面 cover-${p.cover}`);

// ---------- 文案校验 ----------
const len = s => [...(s || '')].length;
const URL_RE = /https?:\/\/[^\s)）\]]+/g;
const xWeight = s => { let n = 0; const t = (s || '').replace(URL_RE, () => { n += 23; return ''; }); for (const c of t) n += c.codePointAt(0) > 0x10ff ? 2 : 1; return n; };

function checkFirstTag(id, list) {
  if (!list?.length) err(id, '没有标签 / 话题');
  else if (list[0] !== config.account) err(id, `第一个标签应为账号名「${config.account}」，现在是「${list[0]}」`);
}
function checkDomestic(id, text) {
  if (/https?:\/\/|www\.|\b[\w-]+\.(com|cn|net|io|ai|dev)\b/i.test(text)) err(id, '国内平台不放链接');
  if (/微信|V信|vx|wx[:：]|加我/i.test(text)) err(id, '国内平台不放微信号 / 联系方式');
  const g = text.match(/去主页|主页领|评论区领|评论区扣|私信我|私信领|扫码/);
  if (g) err(id, `国内平台不写引流话术「${g[0]}」`);
  for (const w of config.bannedWordsDomestic) if (new RegExp(`\\b${w}\\b`, 'i').test(text)) err(id, `国内平台不写海外厂商 / 模型名「${w}」，改用 AI、Agent 代称`);
}
function checkUtm(id, text) {
  for (const u of text.match(URL_RE) || []) {
    if (/github\.com|youtu\.?be|bilibili\.com|x\.com|twitter\.com/.test(u)) continue;
    if (!/utm_source=/.test(u) || !/utm_campaign=/.test(u)) warn(id, `链接没带 utm（utm_source / utm_campaign）：${u}`);
    else if (!new RegExp(`utm_source=${id}\\b`).test(u)) warn(id, `utm_source 不是 ${id}：${u}`);
  }
}
const need = (id, v, name) => { if (!v) err(id, `${name}为空`); };

if (active('bilibili')) { const p = platforms.bilibili; need('bilibili', p.title, '标题'); need('bilibili', p.desc, '简介');
  if (len(p.title) > 80) err('bilibili', `标题 ${len(p.title)} 字，上限 80`); if (len(p.desc) > 2000) err('bilibili', `简介 ${len(p.desc)} 字，上限 2000`);
  if (p.tags.length > 12) warn('bilibili', `标签 ${p.tags.length} 个，B站最多 12 个`); checkFirstTag('bilibili', p.tags); checkUtm('bilibili', p.desc);
  if (chapters.length && !/\d{1,2}:\d{2}/.test(p.desc)) warn('bilibili', '简介里没有章节时间轴'); }
if (active('xiaohongshu')) { const p = platforms.xiaohongshu; need('xiaohongshu', p.title, '标题'); need('xiaohongshu', p.body, '正文');
  if (len(p.title) > 20) err('xiaohongshu', `标题 ${len(p.title)} 字，上限 20`); if (len(p.body) > 1000) err('xiaohongshu', `正文 ${len(p.body)} 字，上限 1000`);
  checkFirstTag('xiaohongshu', p.topics); checkDomestic('xiaohongshu', `${p.title}\n${p.body}`); }
if (active('douyin')) { const p = platforms.douyin; need('douyin', p.title, '标题');
  if (len(p.title) > 30) err('douyin', `标题 ${len(p.title)} 字，上限 30`); if (p.topics.length > 5) err('douyin', `话题 ${p.topics.length} 个，上限 5`);
  checkFirstTag('douyin', p.topics); checkDomestic('douyin', `${p.title}\n${p.body}`); }
if (active('channels')) { const p = platforms.channels; const n = len(p.shortTitle);
  if (n < 6 || n > 16) err('channels', `短标题 ${n} 字，要求 6–16`);
  if (/[^\p{L}\p{N}\s“”《》"':：+?%°]/u.test(p.shortTitle)) warn('channels', '短标题含特殊符号，视频号可能不收');
  checkFirstTag('channels', p.topics); checkDomestic('channels', `${p.shortTitle}\n${p.desc}`); }
if (active('youtube')) { const p = platforms.youtube; need('youtube', p.title, '标题');
  if (len(p.title) > 100) err('youtube', `标题 ${len(p.title)} 字，上限 100`); if (len(p.desc) > 5000) err('youtube', `简介 ${len(p.desc)} 字，上限 5000`);
  if (/[<>]/.test(p.title + p.desc)) err('youtube', '标题 / 简介不能有 < >'); if (p.tags.join(',').length > 500) err('youtube', '标签总长超过 500 字符');
  checkFirstTag('youtube', p.tags); checkUtm('youtube', p.desc); }
if (active('x')) { const p = platforms.x; need('x', p.text, '推文'); const w = xWeight(p.text);
  if (w > 280) warn('x', `推文加权长度 ${w}，超过 280 需要 Premium`); checkUtm('x', p.text); }
if (active('instagram')) { const p = platforms.instagram; need('instagram', p.caption, '配文');
  if (len(p.caption) > 2200) err('instagram', `配文 ${len(p.caption)} 字，上限 2200`);
  const h = (p.caption.match(/#[^\s#]+/g) || []).length; if (h > 30) err('instagram', `话题标签 ${h} 个，上限 30`);
  if (URL_RE.test(p.caption)) warn('instagram', 'IG 配文里的链接点不了，建议写「主页简介里的链接」'); URL_RE.lastIndex = 0; }
if (active('threads')) { const p = platforms.threads; need('threads', p.text, '帖子');
  if (len(p.text) > 500) err('threads', `帖子 ${len(p.text)} 字，上限 500`);
  const links = (p.text.match(URL_RE) || []).length; if (links > 5) err('threads', `链接 ${links} 个，上限 5`);
  if (/(^|\s)#[^\s#]+/.test(p.text)) warn('threads', '正文里的 #xx 不会变成话题，话题请写在「**话题：**」行'); checkUtm('threads', p.text); }

// ---------- 顶层 ----------
if (!series) err('meta', '一级标题解析不出系列名（格式：# 系列名 · 第 N 期｜本期标题）');
if (!Number.isFinite(episode)) err('meta', '缺「> 序号：N」');
let scheduledAt = null;
if (meta['定时发布']) {
  const m = meta['定时发布'].match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})$/);
  if (!m) err('meta', `定时发布格式不对：${meta['定时发布']}（应为 2026-11-20 18:00）`);
  else {
    const pad = s => s.padStart(2, '0');
    scheduledAt = `${m[1]}-${pad(m[2])}-${pad(m[3])}T${pad(m[4])}:${m[5]}:00+08:00`;
    if (new Date(scheduledAt) < new Date()) warn('meta', `建议发布时间 ${meta['定时发布']} 已经过去`);
  }
}
const subtitles = fs.existsSync(rel('字幕.srt')) ? '字幕.srt' : null;

const pub = { schema: 'video-publish-prep/v1', id: `${series}-${episode}`, series, episode, title, scheduledAt,
  generatedAt: new Date().toISOString(), video, covers, subtitles, chapters, platforms };

// ---------- 输出 ----------
const activeList = Object.keys(platforms).filter(active);
const skipped = Object.entries(platforms).filter(([, p]) => p.skip).map(([id, p]) => `${id}（${p.skip}）`);
console.log(`\n${pub.id}｜${title}`);
console.log(`视频：${video.width}x${video.height} ${video.durationSec}s ${(video.sizeBytes / 1024 ** 2 || 0).toFixed(1)}MB faststart=${video.faststart}`);
console.log(`发布：${activeList.join(', ') || '无'}`);
if (skipped.length) console.log(`跳过：${skipped.join(', ')}`);
console.log('');
for (const w of warns) console.log(w);
for (const e of errors) console.log(e);
if (errors.length) { console.log(`\n共 ${errors.length} 个错误，未写出 publish.json。改 md 后重跑。`); process.exit(1); }
fs.writeFileSync(outPath, JSON.stringify(pub, null, 2) + '\n');
console.log(`\n✅ 校验通过 → ${outPath}`);
