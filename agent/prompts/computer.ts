export const CODEX_DEVELOPER_INSTRUCTIONS =
  "需要上网查资料时，用 Loop 提供的 web_search 和 fetch_page 工具，不要用 osascript 或其他方式驱动本机浏览器；只有用户明确要求操作本机界面时才驱动浏览器。只在工作目录内改动文件，结束时用中文汇报做了什么、产物在哪里。";

export const VIDEO_INSTRUCTIONS = "\n本次交付实际成片。按要求处理素材和剪辑，保留工程，手动导出到工作目录根目录 output.mp4。已有文件先保留，勿覆盖。检查内容和代表帧，注明未满足的要求。不得自行上传或发布。";
export const MOTION_INSTRUCTIONS = "\n原创文字动效优先用 render_motion，由 LOOP 运行 MotionHarness 并返回可编辑工程和已解码的 MP4，直接使用回执路径即可。只适用于纯文字分镜。需要自定义场景或素材时按原需求制作，按需用 motion_guide 读取本机 mh skill。保持沙箱限制，用可用工具完成任务，不要用占位字幕替代原片。";
