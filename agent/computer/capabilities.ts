import { fileMethods } from "../skills/task-methods";
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

export type Command = { bin: string; prefix: string[] };
export type MediaTools = Partial<Record<"mh" | "ffprobe" | "ffmpeg", Command>>;
const exec = promisify(execFile);
const file = (path: string) => statSync(path, { throwIfNoEntry: false })?.isFile();

// Only resolve fixed tools from the application environment. Never search the task
// directory or execute a shell wrapper supplied in a model argument.
export function mediaTools(path = process.env.PATH ?? ""): MediaTools {
  const dirs = path.split(delimiter).map(s => s.replace(/^"|"$/g, "")).filter(isAbsolute);
  const win = process.platform === "win32";
  const lookup = (name: string, roots = dirs) => {
    for (const root of roots) {
      const bin = join(root, name + (win ? ".exe" : ""));
      if (file(bin)) return { bin, prefix: [] };
    }
  };
  let mh: Command | undefined = lookup("mh");
  const mediaRoots = [...dirs];
  if (win && !mh) {
    const node = lookup("node");
    for (const root of dirs) {
      const cli = join(root, "node_modules", "@motionharness", "cli");
      if (!node || !file(join(cli, "bin", "mh"))) continue;
      // npm installs a .cmd shim on Windows. Invoke its entry point directly.
      mh = { bin: node.bin, prefix: [join(cli, "bin", "mh")] };
      mediaRoots.push(join(cli, "node_modules", "@motionharness", "media-win32-" + process.arch, "media"));
      break;
    }
  }
  return { mh, ffprobe: lookup("ffprobe", mediaRoots), ffmpeg: lookup("ffmpeg", mediaRoots) };
}

export async function command(tool: Command, args: string[], cwd: string, signal?: AbortSignal, timeout = 15000) {
  signal?.throwIfAborted();
  const { stdout } = await exec(tool.bin, [...tool.prefix, ...args], {
    cwd, windowsHide: true, timeout, signal, maxBuffer: 2 ** 20, encoding: "utf8",
  });
  signal?.throwIfAborted();
  return stdout;
}

const specs = [
  { id: "mh", title: "MotionHarness", use: "Codex 分镜动效与可编辑工程", args: ["--version"] },
  { id: "ffmpeg", title: "FFmpeg", use: "素材剪辑、转码与合成", args: ["-version"] },
  { id: "ffprobe", title: "FFprobe", use: "视频流、尺寸与时长核验", args: ["-version"] },
] as const;

export async function mediaInventory(tools = mediaTools()) {
  return Promise.all(specs.map(async ({ id, title, use, args }) => {
    const tool = tools[id];
    const info = { id, title, use };
    if (!tool) return { ...info, status: "missing" };
    try {
      const out = await command(tool, [...args], dirname(tool.bin), undefined, 5000);
      const version = out.match(/^(?:mh|MotionHarness|ffmpeg version|ffprobe version)\s+([\w.+-]+)/i)?.[1];
      if (version) return { ...info, status: "detected", version };
    } catch { /* Keep paths and raw environment errors local. */ }
    return { ...info, status: "probe_failed" };
  }));
}

export function videoRequest(text: string) {
  const q = text.split(/【关联资料|\n（附件：/)[0];
  // Writing an intro for an existing video does not request an MP4 export.
  if (/(?:视频号?|成片|短片)(?:的)?(?:开头|标题|封面文字|封面文案|冷开场|前[三十\d]+秒口播)/.test(q)
      && !/导出|渲染|剪成|做成视频|生成成片|制作成片|动画|动效|剪辑|mp4/i.test(q)) return false;
  if (fileMethods["conversation.execution.pptx"].test(q) && !/视频|短片|成片|mp4|video/i.test(q)) return false;
  if (/(?:不(?:要|用|必|需(?:要)?)?|无需|禁止|暂缓)(?:制作|生成|剪辑|导出|产出|输出|交付|做)(?:任何|最终|新)?(?:视频|成片|动画|mp4)/i.test(q)) return false;
  if (/不要.{0,6}(?:制作|生成|剪辑|导出)|(?:只|仅|先)(?:要|写|给|做|讨论|看).{0,8}(?:脚本|文案|分镜|方案|创意|分析)|(?:视频|动画)(?:的)?(?:文案|脚本|创意|方案|分析|教程)|怎么做|如何制作|能否|能不能|可以.{0,20}吗|(?:视频|动画).{0,6}(?:脚本|文案|教程|分镜|方案)$/.test(q)) return false;
  if (/(?:视频|动画|动效|短片|成片|mp4).{0,15}(?:加|配|补|换|去掉|移除).{0,8}音效/i.test(q)
      && !/怎么|如何|是否|建议|方案|教程|分析|不要|不用|无需|不加|不配|别加|别配|[?？]/.test(q)) return true;
  return /(?:做|制作|生成|剪|导出|渲染|合成|改成|转成|交付|产出|输出).{0,35}(?:视频|动画|动效|宣传片|短片|成片|mp4)|(?:视频|动画|短片|成片).{0,15}(?:剪辑|渲染|导出|做出来|制作出来)|(?:make|render|create|edit).{0,24}(?:video|animation|mp4)/i.test(q);
}

export async function inventory(host: () => Promise<any>, tools = mediaTools()) {
  const [executor, media] = await Promise.all([host().catch(() => null), mediaInventory(tools)]);
  const codex = executor?.configured && executor?.installed ? "configured" :
    executor?.installed === false ? "missing" : executor?.configured === false ? "unconfigured" : "unknown";
  return {
    codex, media,
    next: codex === "missing" ? "设置 → 常用设置 → 电脑任务运行环境" :
      codex === "unconfigured" ? "设置 → 模型 → 电脑任务" :
      "detected 仅表示宿主版本探测通过。按任务使用 computer_task，以执行和文件核验回执为准。",
  };
}
