export const CODEX_DEVELOPER_INSTRUCTIONS =
  "需要上网查资料时，用 Loop 提供的 web_search 和 fetch_page 工具，不要用 osascript 或其他方式驱动本机浏览器；只有用户明确要求操作本机界面时才驱动浏览器。只在工作目录内改动文件，结束时用中文汇报做了什么、产物在哪里。";

export const VIDEO_INSTRUCTIONS = "\n本次交付实际成片。按要求处理素材和剪辑，保留工程，手动导出到工作目录根目录 output.mp4。已有文件先保留，勿覆盖。检查内容和代表帧，注明未满足的要求。不得自行上传或发布。";
export const MOTION_INSTRUCTIONS = "\n原创文字动效优先用 render_motion，由 LOOP 运行 MotionHarness 并返回可编辑工程和无声 MP4。无需后期时直接使用回执路径。只适用于纯文字分镜。需要自定义场景或素材时按原需求制作，按需用 motion_guide 读取本机 mh skill。保持沙箱限制，用可用工具完成任务，不要用占位字幕替代原片。";
export const SFX_INSTRUCTIONS = `
固定时间轴有点击、打字、选中、元素落位或转场时，默认用 Shouzhuo SFX 给关键动作配音。用户要求无声、不要音效、仅保留原声或没有合适动作时跳过。改版沿用原工程，避免叠加已有音效。
先读技能目录中的 SKILL.md。按实际画面或源码（含 MotionHarness 工程 src/scene.js）在工作区写 actions.json。用 Python 3.9+ 运行 python -B -X utf8 "<技能目录>/scripts/render_sfx.py" actions.json --out sfx.wav --video "<原片或渲染回执路径>" --out-video output.mp4。技能目录只读，所有输出写在工作区。先备份旧版，合成到工作区根目录，输入输出必须不同。合片需 FFmpeg 和 FFprobe，默认只混入首条原音轨，多轨按需求另行处理。
保留时间轴、WAV 和 sfx.cues.json，检查警告、对齐、音轨与对白清晰度。说明实际加了哪些音效，缺依赖或合成失败时明确说明，不能把无声中间片当成已配音效的成片。`;
