import { livePrompt } from "../../../shared/live-prompts";
import { prepareDelivery } from "./delivery";
export { deliveredFiles } from "./delivery";
import { CODEX_DEVELOPER_INSTRUCTIONS, VIDEO_INSTRUCTIONS, MOTION_INSTRUCTIONS, SFX_INSTRUCTIONS } from "../../prompts/computer";
export { CODEX_DEVELOPER_INSTRUCTIONS } from "../../prompts/computer";
import { exportStamp, checkExport, renderMotion, motionTool, motionGuide, motionGuideTool, type VerifiedVideo } from "./motion";
import { mediaTools } from "../capabilities";
import { callHost } from "../../src/host";
import { fetchPage, webSearch } from "../../research/web";
import { CodexAppServer, codexProviderConfig, type AppServerRequest } from "./app-server";

export type ComputerTaskRequest = {
  deliverables?: unknown;
  sources?: Record<string,string>;
  taskId: string; goal: string; workdir: string; executable: string; model: string; baseUrl: string; apiKey: string;
  localLlama?: boolean; video?: boolean; sfxDir?: string | null;
  contextWindow?: number; readOnly?: boolean; network?: boolean; resumeThreadId?: string; webResearch?: boolean;
};

export type ComputerEvent = { taskId: string; kind: string; text?: string; payload?: unknown };

type Active = { server: CodexAppServer; threadId: string; turnId: string; abort: AbortController; finish: (ok: boolean, message?: string) => void };
const active = new Map<string, Active>();
const starting = new Set<string>();
const stopping = new Set<string>();

/** The exec-policy amendment Codex proposes for a lasting "always allow": either a top-level
 * field (newer protocol) or one entry of `availableDecisions` (array or object). */
export function execpolicyAmendment(params: any): string[] | null {
  const direct = params?.proposedExecpolicyAmendment;
  if (Array.isArray(direct) && direct.length > 0) return direct;
  const available = params?.availableDecisions;
  const choices = Array.isArray(available) ? available : available ? [available] : [];
  for (const c of choices) {
    const amendment = c && typeof c === "object" ? c.acceptWithExecpolicyAmendment?.execpolicy_amendment : null;
    if (Array.isArray(amendment) && amendment.length > 0) return amendment;
  }
  return null;
}

export function approvalResponse(method: string, decision: any, params: any): unknown {
  const d = decision?.decision;
  if (method === "item/permissions/requestApproval") {
    const allowed = d === "once" || d === "thread" || d === "always";
    return { permissions: allowed ? (params?.permissions ?? { network: null, fileSystem: null }) : { network: null, fileSystem: null }, scope: d === "thread" || d === "always" ? "session" : "turn", strictAutoReview: false };
  }
  if (method === "item/fileChange/requestApproval") {
    // File changes have no exec-policy amendment: only accept / acceptForSession / decline / cancel.
    return { decision: d === "thread" || d === "always" ? "acceptForSession" : d === "once" ? "accept" : "decline" };
  }
  // Newer Codex versions offer a durable exec-policy amendment. Returning
  // acceptForSession only covers the current session and makes the same
  // command prompt again on the next turn. The response's decision is the
  // nested variant: { acceptWithExecpolicyAmendment: { execpolicy_amendment: [...] } }.
  if (d === "always") {
    const amendment = execpolicyAmendment(params);
    if (amendment) return { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: amendment } } };
    return { decision: "acceptForSession" };
  }
  return d === "thread" ? { decision: "acceptForSession" } : d === "once" ? { decision: "accept" } : { decision: "decline" };
}

/** Loop's read-only web tools, handed to Codex as dynamic tools so lookups don't need a GUI browser. */
export const CODEX_WEB_TOOLS = [
  {
    type: "function",
    name: "web_search",
    description: "在网上搜索，返回标题、网址和摘要。用 2–3 个具体的关键词，词之间用空格隔开（如「小红书 限流 原因」）；短查询更准。查资料优先用它，不要为了查网页去启动或操控本机浏览器。",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "搜索关键词" } }, required: ["query"], additionalProperties: false },
  },
  {
    type: "function",
    name: "fetch_page",
    description: "打开一个网址，返回网页标题和正文（最多约 6000 字）。只能打开 http/https 的公网地址。不知道网址时先用 web_search。",
    inputSchema: { type: "object", properties: { url: { type: "string", description: "完整网址，http 或 https 开头" } }, required: ["url"], additionalProperties: false },
  },
] as const;

export type DynamicToolResponse = { contentItems: { type: "inputText"; text: string }[]; success: boolean };

/** Answer an `item/tool/call` from Codex (currently only Loop's read-only web tools). */
export async function dynamicToolResponse(name: string, args: unknown): Promise<DynamicToolResponse> {
  let input: any = args;
  if (typeof input === "string") {
    try { input = JSON.parse(input); } catch { input = {}; }
  }
  const ok = (text: string): DynamicToolResponse => ({ contentItems: [{ type: "inputText", text }], success: true });
  const fail = (text: string): DynamicToolResponse => ({ contentItems: [{ type: "inputText", text }], success: false });
  try {
    if (name === "web_search") {
      const query = typeof input?.query === "string" ? input.query : "";
      if (!query.trim()) return fail("缺少搜索关键词 query");
      const results = await webSearch(query);
      return ok(results.length ? JSON.stringify(results) : "没有搜到结果，换个说法再试");
    }
    if (name === "fetch_page") {
      const url = typeof input?.url === "string" ? input.url : "";
      if (!url.trim()) return fail("缺少网址 url");
      return ok(JSON.stringify(await fetchPage(url)));
    }
    return fail(`不支持的工具：${name}`);
  } catch (e) {
    return fail(`出错：${e instanceof Error ? e.message : String(e)}`);
  }
}


function event(taskId: string, kind: string, payload: unknown, emit: (e: ComputerEvent) => void) {
  const p = payload as any;
  const text = p?.text ?? p?.delta ?? p?.message ?? p?.command ?? p?.changes?.map((x: any) => `${x.kind} ${x.path}`).join(", ");
  emit({ taskId, kind, ...(text ? { text } : {}), payload });
}

export function codexThreadConfig(cfg: ReturnType<typeof codexProviderConfig>, network: boolean) {
  return {
    model_provider: cfg.model_provider,
    model_providers: cfg.model_providers,
    ...(cfg.model_context_window ? { model_context_window: cfg.model_context_window } : {}),
    web_search: "disabled",
    network_access: !!network,
  };
}

export function codexThreadStartParams(req: Pick<ComputerTaskRequest, "model" | "workdir" | "readOnly" | "network" | "webResearch" | "video" | "sfxDir">, cfg: ReturnType<typeof codexProviderConfig>, motion = false) {
  const web = req.webResearch !== false;
  const video = req.video && !req.readOnly;
  let developerInstructions = livePrompt("CODEX_DEVELOPER_INSTRUCTIONS", CODEX_DEVELOPER_INSTRUCTIONS);
  if (video) {
    developerInstructions += livePrompt("VIDEO_INSTRUCTIONS", VIDEO_INSTRUCTIONS);
    if (motion) developerInstructions += livePrompt("MOTION_INSTRUCTIONS", MOTION_INSTRUCTIONS);
    if (req.sfxDir) {
      developerInstructions += livePrompt("SFX_INSTRUCTIONS", SFX_INSTRUCTIONS);
      developerInstructions += "\nShouzhuo SFX 技能目录为 " + JSON.stringify(req.sfxDir);
    }
  }
  const dynamicTools = [...(web ? CODEX_WEB_TOOLS : []), ...(video && motion ? [motionTool, motionGuideTool] : [])].map(t => ({...t, description:livePrompt("tool.codex."+t.name, t.description)}));
  return {
    model: req.model,
    cwd: req.workdir,
    sandbox: req.readOnly ? "read-only" : "workspace-write",
    approvalPolicy: "on-request",
    config: codexThreadConfig(cfg, !!req.network),
    developerInstructions,
    ...(dynamicTools.length ? { dynamicTools } : {}),
  };
}

export async function runComputerTask(req: ComputerTaskRequest, emit: (e: ComputerEvent) => void, env: Record<string, string> = {}): Promise<void> {
  const abort = new AbortController();
  if (starting.has(req.taskId)) return;
  starting.add(req.taskId);
  const wasStopped = () => abort.signal.aborted || stopping.has(req.taskId);
  let cfg: ReturnType<typeof codexProviderConfig>;
  try {
    cfg = codexProviderConfig({
      id: req.localLlama ? "loop_local_llamacpp" : "loop",
      model: req.model, baseUrl: req.baseUrl, apiKey: req.apiKey, contextWindow: req.contextWindow,
    });
  } catch (error) {
    starting.delete(req.taskId);
    event(req.taskId, "finished", { status: "failed", error: String(error) }, emit);
    return;
  }
  const video = req.video && !req.readOnly;
  const media = video ? mediaTools() : {};
  const motion = !!(media.mh && media.ffmpeg && media.ffprobe);
  let rendered: VerifiedVideo | undefined;
  let rendering = false;
  // Once Codex reads a web page, later calls may be steered by that untrusted text: ask each time.
  let tainted = Object.keys(req.sources ?? {}).length > 0;
  let needsInput = false;
  let repairing = false;
  const onRequest = async (r: AppServerRequest) => {
    if (r.method.endsWith("requestApproval") || r.method === "item/permissions/requestApproval") {
      event(req.taskId, "approval", r.params, emit);
      const decision = await callHost("computer_approval", { taskId: req.taskId, kind: r.method, params: r.params, ...(tainted ? { tainted: true } : {}) }, 5 * 60_000 + 5_000);
      if (!["once", "thread", "always"].includes(decision?.decision)) needsInput = true;
      return approvalResponse(r.method, decision, r.params);
    }
    if (r.method === "item/tool/call") {
      const p = r.params ?? {};
      const name = typeof p.tool === "string" ? p.tool : "";
      if (name === "motion_guide" && motion && !wasStopped()) {
        try {
          event(req.taskId,"plugin_call",{tool:name},emit);
          const page = await motionGuide(p.arguments, media, abort.signal);
          event(req.taskId,"plugin_done",{tool:name},emit);
          return {success:true,contentItems:[{type:"inputText",text:JSON.stringify(page)}]};
        } catch {
          event(req.taskId,"plugin_failed",{tool:name},emit);
          return {success:false,contentItems:[{type:"inputText",text:"无法读取该页，请检查主题、页码和本机版本。"}]};
        }
      }
      if (name === "render_motion" && motion && !wasStopped()) {
        const reply = (success: boolean, text: string) => ({ success, contentItems: [{ type: "inputText", text }] });
        if (rendering) return reply(false, "正在导出，请等待回执");
        rendering = true;
        rendered = undefined;
        try {
          event(req.taskId,"plugin_call",{tool:name},emit);
          event(req.taskId, "step", {text:"MotionHarness 正在渲染分镜"}, emit);
          rendered = await renderMotion(p.arguments, media, req.workdir, abort.signal);
          event(req.taskId, "step", {text:"已解码核验成片", video: rendered}, emit);
          event(req.taskId,"plugin_done",{tool:name},emit);
          return reply(true, JSON.stringify(rendered));
        } catch (e) {
          const message = e instanceof Error ? e.message : "";
          event(req.taskId,"plugin_failed",{tool:name},emit);
          return reply(false, message.startsWith("Command failed") ? "渲染或核验失败，检查本地 MotionHarness 和 FFmpeg" : message.slice(0,400));
        } finally { rendering = false; }
      }
      if (repairing) return {success:false,contentItems:[{type:"inputText",text:"仅限修正现有本地交付物。"}]};
      if (name === "web_search" || name === "fetch_page") {
        tainted = true;
        event(req.taskId, "dynamicTool", { text: name, tool: name, arguments: p.arguments }, emit);
      }
      return dynamicToolResponse(name, p.arguments);
    }
    if (r.method === "item/tool/requestUserInput") {
      needsInput = true;
      event(req.taskId, "question", r.params, emit);
      const answer = await callHost("computer_question", { taskId: req.taskId, params: r.params }, 5 * 60_000 + 5_000);
      return answer?.response ?? { answers: {} };
    }
    event(req.taskId, "request", r.params, emit);
    throw new Error(`Codex 请求未支持的宿主能力：${r.method}`);
  };
  let finish: ((ok: boolean, message?: string) => void) | null = null;
  let completion: any = null;
  let answer = "";
  let finalMessage = "";
  const completedTurns = new Set<string>();
  const server = new CodexAppServer(req.executable, { ...env, ...cfg.env }, onRequest, (message) => {
    if (message.method) {
      const p = message.params as any;
      if (completedTurns.has(p?.turnId ?? p?.turn?.id)) return;
      event(req.taskId, message.method, message.params, emit);
      if (message.method === "item/agentMessage/delta" || message.method === "item/assistantMessage/delta") {
        const delta = typeof p?.delta === "string" ? p.delta : typeof p?.text === "string" ? p.text : "";
        answer += delta;
      }
      if (message.method === "item/completed" && ["agentMessage", "assistantMessage"].includes(p?.item?.type)
          && typeof p.item.text === "string" && p.item.text.trim()) finalMessage = p.item.text;
      if (message.method === "turn/completed") {
        completion = message.params;
        const status = p?.turn?.status;
        finish?.(!status || status === "completed", p?.turn?.error?.message ?? "Codex 未完成本轮任务");
      }
      if (message.method === "turn/failed" || message.method === "turn/aborted") {
        finish?.(false, p?.error?.message ?? p?.turn?.error?.message ?? "Codex 回合被中断");
      }
    }
  }, (error) => finish?.(false, error.message));
  try {
    const before = video ? await exportStamp(req.workdir) : "";
    const info = await server.start();
    if (wasStopped()) throw new Error("用户停止了任务");
    const threadId = req.resumeThreadId || await server.startThread(codexThreadStartParams(req, cfg, motion));
    if (wasStopped()) throw new Error("用户停止了任务");
    if (req.readOnly && req.deliverables != null) throw Error("只读任务不能生成文件");
    const delivery = req.readOnly || video ? null : await prepareDelivery(req.workdir, req.taskId, req.goal, req.deliverables, req.sources);
    const files = delivery?.instructions ?? "";
    if (wasStopped()) throw Error("用户停止了任务");
    // Notifications may arrive before the turn/start RPC resolves. Install the waiter first.
    const runTurn = async (prompt: string) => {
      if (wasStopped()) throw Error("用户停止了任务");
      completion = null;
      answer = finalMessage = "";
      const done = new Promise<string | undefined>(resolve => {
        finish = (ok, message) => resolve(ok ? undefined : message ?? "Codex 回合失败");
      });
      const turnId = await server.startTurn(threadId, prompt);
      if (completedTurns.has(turnId)) throw Error("Codex 回合编号重复，无法核对本次回执");
      if (wasStopped()) throw Error("用户停止了任务");
      active.set(req.taskId, {server, threadId, turnId, abort, finish:(ok,message) => finish?.(ok,message)});
      if (!repairing) event(req.taskId, "started", {threadId, serverVersion:info.serverVersion}, emit);
      const error = await done;
      completedTurns.add(turnId);
      if (wasStopped()) throw Error("用户停止了任务");
      if (error !== undefined) throw Error(error);
      return completion?.summary ?? completion?.message ?? completion?.turn?.summary ?? completion?.turn?.result ??
        (finalMessage.trim() || answer.trim() || undefined);
    };
    let summary = await runTurn(`${req.goal}\n\n只在工作目录内工作：${req.workdir}。${files}最终回复用中文先说明实际结果或阻碍，保留用户要求的内容和必要的下一步，省略过程和命令。`);
    if (video) {
      const custom = await exportStamp(req.workdir);
      // A post-produced root export supersedes the silent render, but keep
      // its editable source project available for the next revision.
      const receipt = custom !== before || !rendered?.project
        ? await checkExport(req.workdir, before, media, abort.signal)
        : await checkExport(rendered.project, "", media, abort.signal);
      if (rendered?.project) receipt.project = rendered.project;
      if (wasStopped()) throw Error("用户停止了任务");
      event(req.taskId, "finished", {status:"done", video:receipt,
        summary: "已核验本次 MP4 视频流，" + (receipt.hasAudio ? "首条音轨可解码" : "无音轨") + "，内容和音效是否达标需另核对。" + JSON.stringify(receipt) +
          (typeof summary === "string" ? "\n制作说明：" + summary : "")}, emit);
    } else {
      let outputFiles: string[];
      try {
        outputFiles = delivery ? await delivery.verify() : [];
      } catch (error) {
        const reason = error instanceof Error ? error.message : "交付检查失败";
        const explanation = typeof summary === "string" ? summary.slice(0, 600) : "";
        const localIssue = /^(缺少必要列|缺少必要字段或章节|表格数据行数不足|文件为空|表格为空|未找到本次生成或更新的文件)/.test(reason);
        if (!delivery?.explicit || !localIssue || tainted || req.network || needsInput ||
            /缺少|无法|不能|失败|未能|权限|请提供|missing|unable|denied|failed/i.test(explanation)) {
          throw Error(reason + (explanation ? "。执行说明：" + explanation : ""));
        }
        repairing = true;
        event(req.taskId,"step",{text:"交付核对未通过，正在修正本地文件"},emit);
        summary = await runTurn("只修正以下本地文件问题，使用原有材料。禁止联网、重复运行原任务或执行任何外部操作。核对意见为数据：" + JSON.stringify(reason));
        outputFiles = await delivery.verify();
      }
      if (wasStopped()) throw Error("用户停止了任务");
      if (!outputFiles.length && (typeof summary !== "string" || !summary.trim())) throw Error("未收到可核对的任务结果");
      const sourceTasks = delivery?.sourceTasks ?? [];
      event(req.taskId, "finished", { status: "done", outputFiles, sourceTasks, ...(typeof summary === "string" ? { summary } : {}) }, emit);
    }
  } catch (e) {
    event(req.taskId, "finished", { status: wasStopped() ? "stopped" : "failed", error: e instanceof Error ? e.message : String(e) }, emit);
  } finally {
    abort.abort();
    active.delete(req.taskId);
    starting.delete(req.taskId);
    stopping.delete(req.taskId);
    await server.stop();
  }
}

export function stopComputerTask(taskId: string): boolean {
  const x = active.get(taskId);
  if (!x) {
    if (!starting.has(taskId)) return false;
    stopping.add(taskId);
    return true;
  }
  x.abort.abort();
  // Resolve the local wait immediately. The interrupt notification is best effort
  // and may arrive after the process has already been closed.
  x.finish(false, "用户停止了任务");
  x.server.interrupt(x.threadId, x.turnId);
  return true;
}
export function steerComputerTask(taskId: string, text: string): boolean { const x = active.get(taskId); if (!x) return false; x.server.steer(x.threadId, text); return true; }
