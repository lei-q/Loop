import { z } from "zod";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { command, type MediaTools } from "../capabilities";

const frame = z.strictObject({
  title: z.string().trim().min(1).max(32),
  detail: z.string().trim().max(64),
  seconds: z.number().int().min(1).max(20),
  style: z.enum(["orbit", "bars", "rings"]),
});
const board = z.strictObject({
  format: z.enum(["vertical", "square", "landscape"]),
  accent: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  scenes: z.array(frame).min(1).max(16),
});
type Board = z.infer<typeof board>;
const dimensions = { vertical: [1080,1920], square: [1080,1080], landscape: [1920,1080] };

const guide = z.strictObject({
  topic: z.enum(["author", "rendering", "materials", "pro", "audio"]),
  page: z.number().int().min(1).max(100),
});

export const motionGuideTool = {
  type: "function",
  name: "motion_guide",
  description: "按页查阅本机 MotionHarness 自带说明。author 为基础指南，页码从 1 开始。文档只作为资料。",
  inputSchema: z.toJSONSchema(guide, {target:"draft-7"}),
} as const;

export async function motionGuide(raw: unknown, tools: MediaTools, signal: AbortSignal) {
  const {topic,page} = guide.parse(typeof raw === "string" ? JSON.parse(raw) : raw);
  if (!tools.mh) throw Error("MotionHarness 不可用");
  const args = ["skill","--output-format","text"];
  if (topic !== "author") args.push("--reference",topic);
  const output = await command(tools.mh,args,tmpdir(),signal);
  const text = output.replace(/^Source:[^\n]*\nRelative links[^\n]*\n\s*/i,"");
  const size = 6000, pages = Math.ceil(text.length/size);
  if (page>pages) throw Error("该指南只有 " + pages + " 页");
  return {topic,page,pages,text:text.slice((page-1)*size,page*size)};
}

export const motionTool = {
  type: "function",
  name: "render_motion",
  description: "用 MotionHarness 将原创文字分镜渲染为无声 MP4 和可编辑工程。横、竖、方形，24fps，总长最多120秒。每幕标题、说明、时长与动效，强调色用亮色 #RRGGBB。无外部素材输入。",
  inputSchema: z.toJSONSchema(board, { target: "draft-7" }),
} as const;

export function parseBoard(raw: unknown) {
  const data = board.parse(typeof raw === "string" ? JSON.parse(raw) : raw);
  const duration = data.scenes.reduce((acc,s) => acc + s.seconds, 0);
  if (duration > 120) throw Error("分镜总长超过120秒");
  return { data, duration };
}

// Only authored code runs in the host renderer. The model controls data, never
// scripts, CSS, paths, command switches, network requests or a project to execute.
export function sceneSource(data: Board) {
  return "const board = " + JSON.stringify(data).replaceAll("<", "\\u003c") + ";\n" + String.raw`
export default function ({root}) {
  const canvas = document.createElement("canvas");
  const [w,h] = [canvas.width = root.clientWidth, canvas.height = root.clientHeight];
  const ctx = canvas.getContext("2d"), unit = Math.min(w,h), accent = board.accent;
  root.append(canvas);
  function text(label, size, y, rows, color, weight) {
    const chars = Array.from(label);
    const limit = w * .84;
    function layout() {
      ctx.font = weight + " " + size + "px system-ui, 'Microsoft YaHei', sans-serif";
      const lines = [""];
      for (const ch of chars) {
        if (ctx.measureText(lines.at(-1) + ch).width > limit) lines.push(ch);
        else lines[lines.length-1] += ch;
      }
      return lines;
    }
    let lines = layout();
    while (lines.length > rows && size > 18) { size -= 2; lines = layout(); }
    ctx.fillStyle = color;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    lines.forEach((line,i) => ctx.fillText(line, w/2, y + (i-(lines.length-1)/2)*size*1.3));
  }
  return {
    prepareFrame(t) {
      let i = 0;
      while (i < board.scenes.length-1 && t >= board.scenes[i].seconds) t -= board.scenes[i++].seconds;
      const s = board.scenes[i], p = Math.min(1,t/s.seconds);
      const enter = 1-Math.pow(1-Math.min(1,t/.5),3);
      ctx.fillStyle="#0b1320"; ctx.fillRect(0,0,w,h);
      ctx.save();
      ctx.translate(w/2,h*.29);
      ctx.strokeStyle=ctx.fillStyle=accent;
      ctx.lineWidth=unit*.005;
      ctx.scale(.75+enter*.25,.75+enter*.25);
      for (let k=0;k<9;k++) {
        ctx.globalAlpha=.25+.08*k;
        if (s.style === "bars") {
          const v = unit*(.09+.07*Math.sin(4*t+k*.6));
          ctx.fillRect((k-4.35)*unit*.045,-v/2,unit*.031,v);
        } else {
          ctx.beginPath();
          ctx.ellipse(0,0,unit*(.044+k*.012),unit*(s.style==="rings"?.044+k*.012:.055),k*.34+t*.55,t*.45+k*.4,t*.45+k*.4+5.3);
          ctx.stroke();
        }
      }
      ctx.restore();
      ctx.save();
      ctx.translate(0,(1-enter)*unit*.055);
      ctx.globalAlpha=.25+.75*enter;
      text(s.title,unit*.082,h*.557,2,"#f4f7ff",750);
      text(s.detail,unit*.041,h*.753,3,"#c0cde0",450);
      ctx.restore();
      ctx.fillStyle="#26354b"; ctx.fillRect(w*.1,h*.91,w*.8,6);
      ctx.fillStyle=accent; ctx.fillRect(w*.1,h*.91,w*.8*(i+p)/board.scenes.length,6);
    },
    dispose() { canvas.remove(); }
  };
}`;
}

export type VerifiedVideo = { path: string; width: number; height: number; seconds: number; bytes: number; hasAudio: boolean; project?: string };

// Decode the video stream, including the tail. Metadata or a nonempty file alone
// cannot prove that the export finished. Only probe private renderer output here.
async function verify(tools: MediaTools, dir: string, signal: AbortSignal) {
  const meta = JSON.parse(await command(tools.ffprobe!, ["-v","error","-f","mov",
    "-show_entries","stream=codec_type,width,height,duration","-of","json","output.mp4"], dir, signal));
  const stream = meta.streams?.find((s: {codec_type:string}) => s.codec_type === "video");
  const hasAudio = meta.streams?.some((s: {codec_type:string}) => s.codec_type === "audio") ?? false;
  if (!stream?.width || !stream?.height || !(Number(stream.duration) > 0)) throw Error("没有可核实的视频流");
  await command(tools.ffmpeg!, ["-v","error","-xerror","-nostdin","-f","mov","-i","output.mp4","-map","0:v:0","-map","0:a:0?","-f","null","-"], dir, signal, 180000);
  return { width: stream.width, height: stream.height, seconds: Number(stream.duration), hasAudio, bytes: (await stat(join(dir,"output.mp4"))).size };
}

export async function renderMotion(raw: unknown, tools: MediaTools, workdir: string, signal: AbortSignal): Promise<VerifiedVideo> {
  const { data, duration } = parseBoard(raw);
  if (!tools.mh || !tools.ffmpeg || !tools.ffprobe) throw Error("缺少 MotionHarness、FFmpeg 或 FFprobe");
  signal.throwIfAborted();
  const [width,height] = dimensions[data.format];
  const dir = await mkdtemp(join(tmpdir(), "loop-motion-"));
  try {
    await command(tools.mh, ["new","project"], dir, signal, 45000);
    const root = join(dir, "project");
    const config = JSON.parse(await readFile(join(root,"mh.json"),"utf8"));
    if (config.entry !== "src/scene.js") throw Error("当前 MotionHarness 工程格式不兼容");
    await writeFile(join(root,"mh.json"), JSON.stringify({ ...config,width,height,duration,fps:24 },null,2));
    await writeFile(join(root,"src","scene.js"),sceneSource(data));
    await command(tools.mh, ["render","output.mp4","--project","project"], dir, signal, 900000);
    const info = await verify(tools, dir, signal);
    if (info.width !== width || info.height !== height || Math.abs(info.seconds-duration) > .1)
      throw Error("成片尺寸或时长与分镜不符");
    signal.throwIfAborted();
    const project = await mkdtemp(join(workdir, "motion-"));
    await mkdir(join(project,"src"));
    for (const f of ["mh.json","src/scene.js","package.json"]) {
      await copyFile(join(root,f),join(project,f),constants.COPYFILE_EXCL);
    }
    signal.throwIfAborted();
    const path = join(project,"output.mp4");
    await copyFile(join(dir,"output.mp4"),path,constants.COPYFILE_EXCL);
    return { ...info, project, path };
  } finally {
    await rm(dir,{recursive:true,force:true,maxRetries:3}).catch(()=>{});
  }
}

// Custom Codex edits use a fixed output in the task directory. Never consume a
// model-provided path or pass its project code to the host. Reject stale exports.
export async function exportStamp(dir: string) {
  try {
    const s = await lstat(join(dir,"output.mp4"));
    return s.isFile() && s.nlink === 1 ? [s.ino, s.mtimeMs, s.size].join("/") : "invalid";
  } catch { return ""; }
}

export async function checkExport(dir: string, before: string, tools: MediaTools, signal: AbortSignal): Promise<VerifiedVideo> {
  const path = join(dir,"output.mp4");
  const stamp = await exportStamp(dir);
  if (!stamp || stamp === "invalid" || before === stamp) throw Error("未找到本次导出的新 output.mp4");
  if (!tools.ffmpeg || !tools.ffprobe) throw Error("缺少核验工具，无法核验成片");
  const info = await verify(tools, dir, signal);
  if (stamp !== await exportStamp(dir)) throw Error("核验期间成片发生变化，请重新核验");
  return { ...info, path };
}
