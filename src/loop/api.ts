import { snapshotReader } from "./snapshot";
import { normalizeToday } from "./operations";
import type { SkillCard, LiveView, PostRow, CalItem } from "../../spaces/sdk";
export type { SkillParam, SkillCard, LiveComment, LiveView, PostRow, CalItem } from "../../spaces/sdk";
import type { ScheduledCopy, ScheduledPost, Post, PostCheck, PostReceipt } from "../../spaces/sdk";
import { getTransport, invoke, listen, tauriTransport } from "./transport";

export type HistoryAction = { op: "preview" } | { op: "clear"; keys: string[]; previous: string | null } | { op: "undo"; token: string };
export type TaskHistory = {
  entries: { key: string; label: string; status: "done" | "failed" | "cancelled" | "stopped"; at: number | null }[];
  protected: number;
  undo: { token: string; count: number } | null;
};
export type CleanupFolder = "workspace" | "runs" | "logs";
export interface CleanupFile {
  id: string; path: string; bytes: number; modified: number; locked: boolean;
}
export interface CleanupListing {
  folder: CleanupFolder; path: string; files: CleanupFile[]; incomplete: boolean;
  volume: string | null; capacity: number | null; available: number | null;
}

export interface AccountView {
  country?: string | null; publishZone?: string | null;
  weekDelta?: number|null; previousWeekDelta?:number|null;
  comparedAt?:number|null; goal?:string; topic?:string;
  id: string; handle: string; platform: string; phoneId: string; personaId: string; personaName: string;
  status: string; statusNote: string; followers: number | null; followersAt: number | null; delta: number | null;
  trend: (number | null)[]; needsYou: number; replyTrust: string | null;
  profileBio?: string; avatarData?: string | null; profileUpdatedAt?: number | null; profileStatus?: "pending" | "ok" | "error" | string; profileError?: string | null;
}
export interface DeviceEvent {
  seq: number; kind: string; phoneId?: string; app?: string; accountId?: string; objectId: string; at: number; seen: boolean;
}
export interface DeviceHealth {
  connection: {state:string; paused:boolean; reason:string; failures:number; checkedAt:number; lastSeen?:number};
  jobs:{id:string;status:string;skill:string;accountId?:string;pending?:string}[];
  login:string[]; storageFree?:number;storageTotal?:number;measured?:number;
  sources:{app:string;business:boolean;at?:number;available?:boolean}[];
}
export interface PhoneView {
  linkState?: string | null;
  timezoneOffsetMin?:number;
  id: string; name: string; region: "cn" | "gl"; serial: string; city: string | null; exitIp: string | null; timezone: string;
  quietFrom: string; quietTo: string; persona: string | null; accounts: string[]; running: string | null; next: string | null; needsYou: number;
  /** model as adb reported it when added (e.g. PFTM20) */
  model?: string | null;
  /** vmaos cloud phone code; its big screen comes over WebRTC */
  cloud?: string | null;
  /** 投屏清晰度 hd / sd / smooth */
  quality?: string;
  /** Work is waiting for this phone to come back (it dropped): since when (ms) and how long it waits at most. */
  waitingBack?: { since: number; limitSec: number } | null;
}
/** A local document. Only enabled accounts can use its reviewed text in generation. */
export interface BusinessReference {
  id: string; title: string; body: string; source: string;
  accountIds: string[]; revision: number; updatedAt: number;
}
export interface MemoryPolicy { preferences: boolean; experiments: boolean }
export interface Mem {
  id: string; scope: "account" | "persona" | "user" | "loop" | "phone" | "app"; subject: string | null; accountId: string | null;
  kind: string; source: "you" | "data" | "loop"; status: "active" | "pending" | "rejected" | "archived"; text: string; meta: any;
  validUntil: number | null; hits: number; usedAt: number | null; createdAt: number; updatedAt: number;
}
/** The latest memory tidy-up (Loop's「做梦」). */
export interface DreamView {
  id: string; at: number; status: "running" | "done" | "failed"; costCny: number;
  stats: { expired: number; dropped: number; archived: number; merged: number; updated: number; retired: number; added: number; asked: number; skipped: number; note: string };
  changes: { memoryId: string; by: string; op: string; before: string | null; after: string | null; reason: string }[];
}
export interface AskView { id: string; kind: string; accountId: string | null; handle: string | null; phoneId: string | null; title: string; body: string; payload: any; createdAt: number }
export interface DraftView { id: string; kind: string; accountId: string; handle: string; phoneId: string; context: any; text: string; createdAt: number }
export interface RunView { originThread?: string | null;
  methods?:string|null;
  id: string; jobId?: string | null; skillId: string; accountId: string | null; handle: string | null; phoneId: string; status: string; priority: number;
  recovered?: boolean;
  plannedAt: number | null; startedAt: number | null; endedAt: number | null; error: string | null; costCny: number; steps: number;
}
export interface JobView { agreeStreak?:number; promoteAfter?:number; id: string; skillId: string; schedule: string; priority: number; trust: string; enabled: boolean; nextAt: number | null; runs30d: number; ok30d: number; lastAt: number | null; params: any }
export interface MemoryView { id: string; kind: string; source: string; text: string; createdAt: number }
export interface TraceStep {
  seq: number; stepPath: string; intent: string; method: string; action: string; result: string; reason: string; screenshot: string | null; ms: number;
  patch?: { id: string; status: "pending" | "merged" | "rejected"; selector: string } | null;
  /** A model took part; which, how long, how many calls, what it cost; one-sentence summary. */
  usedAi: boolean; aiModel: string | null; aiMs: number; aiCalls: number; costCny: number; confidence: number | null; summary: string;
}
export interface Content { id: string; accountId: string; kind: string; title: string; body: string; media: string[]; status: string; plannedAt: number | null; brief: string }
export interface WeeklyReview {
  since:number;completed:number;prompted:number;failures:number;replies:number;cost:number;
  repeated:{accountId:string|null;handle:string|null;skill:string;count:number}[];
}
export interface TodayView { desktopBookmarks?:string[]; done24h?:number; failed24h?:number; cycle?:import('./cycle').Board; sentence: string; asks: AskView[]; drafts: DraftView[]; accounts: AccountView[]; recent: RunView[]; updatedAt: number }
export interface AccountDetail {
  account: AccountView | null; jobs: JobView[]; runs: RunView[]; memories: MemoryView[]; persona: any;
  snapshot: { at: number; followers: number | null; posts: any[] } | null; vsUsual: { title: string; engagement: number | null; ratio: number | null }[]; contents: Content[];
}

export interface SpaceDef { iconPath?: string; id: string; name: string; short: string; color: string; desc: string; features: string[]; apps: string[]; skillPrefixes: string[]; available: boolean }

export interface UpdateState { phase: string; current: string; version: string | null; notes: string | null; source: string | null; progress: number | null; downloaded: number | null; total: number | null; error: string | null; checkedAt: number | null; waiting?: string | null }

export type ThreadFlag = "pinned" | "archived";
export interface ThreadView {
  id: string; title: string; sub: string; createdAt: number; lastAt: number; refs: string[];
  projectId?: string | null; memoryAccount?: string | null; planStatus?: string | null;
  lastMessageId?: string | null; replyStatus?: "failed" | "stopped" | "replied" | null; taskStatus?: string | null;
  pinned?: boolean; archived?: boolean;
}
export interface ProjectView { id: string; name: string; description: string; createdAt: number; updatedAt: number; threadCount: number }
export interface ReviewedStep {
  id: string; phoneId: string; handle: string; schedule: string; trust: string; version: number;
  jobParams: Record<string, unknown> | null;
}
export interface ChatAction {
  spaceId?:string; tab?:string;
  cancelled?: boolean;
  submissions?: { stepId: string; id: string; at: number; once: boolean }[];
  runSeconds?: number;
  guidedDetail?: string;
  kind: "assign" | "plan" | "open" | "do" | "errand" | "skill_run" | "webWork"; id?: string; skillId?: string | null; accountId?: string | null; schedule?: string | null; page?: string | null; label?: string; done?: boolean;
  /** plan: the skills handed over together, one per step */
  steps?: { skillId: string; accountId: string; guidedDetail?: string; schedule?: string | null; runSeconds?: number }[] | null;
  /** do: a task card (手机任务); errandId once started */
  goal?: string | null; phoneId?: string | null; app?: string | null; errandId?: string;
  /** errand: what this message from the task is (ask / need_you / done / failed / stopped), and answers to pick */
  stage?: "ask" | "need_you" | "done" | "failed" | "stopped" | "playbook"; options?: string[] | null; askKind?: string;
  /** skill_run: a run started from 对话 with run_skill, telling how it went */
  runId?: string;
}
/** One step of a topic's 工作单 (what a bigger job was broken into); `status`: todo | doing | done | failed | skipped. */
export interface PlanStep { seq: number; text: string; status: "todo" | "doing" | "done" | "failed" | "skipped"; note: string; errandId: string | null; updatedAt?: number }

/** P1 desktop task executed by local Codex. */
export interface ComputerTask { outputFiles?: string[]; id: string; threadId: string; messageId: string; goal: string; workdir: string; status: "queued" | "running" | "waiting" | "done" | "failed" | "stopped"; codexThreadId: string | null; model: string | null; sandbox: string; network: boolean; steps: string[]; result: string | null; error: string | null; costCny: number; createdAt: number; startedAt: number | null; endedAt: number | null }

/** 手机任务 being done on a phone (loop-core phone_task/mod.rs). */
export interface PhoneTask {
  id: string; threadId: string; messageId: string; phoneId: string; goal: string; app: string | null;
  status: "running" | "asking" | "need_you" | "paused" | "done" | "failed" | "stopped";
  steps: string[]; question: { kind: string; text: string; options?: string[]; word?: string; askId?: string; why?: string; completionCondition?: string } | null;
  result: string | null; error: string | null; runId: string | null; costCny: number;
  skillId: string | null; skillTitle: string | null; createdAt: number; endedAt: number | null;
  /** The skill is being written right now (the card keeps saying so after you come back). */
  saving: boolean;
  /** The skill it was saved as has been deleted since (the card still says it was saved). */
  skillRemoved: boolean;
  /** Only a failed, read-only metrics script may offer a fresh confirmation card. */
  retryMetrics?: boolean;
  /** `explore`: a read-only task that maps the way and writes it down as a playbook (no 存成流程: its result is the playbook). */
  mode: "do" | "explore" | "sma" | "browser";
}
export interface MessageMeta { localFiles?: string[]; skills?: string[]; files?: string[]; mentions?: string[] }
export interface ChatUpload { name: string; mediaType?: string; data?: string; assetId?: string }
/** Something Loop changed by itself in a chat answer (人设, 记忆); undoable. */
export interface ChatChange { kind: "persona" | "memory_add" | "memory_delete" | "memory_update" | "job" | string; accountId: string; handle: string; label: string; before: any; after: any; memoryId?: string; undone?: boolean }
export interface MessageView {
  id: string; role: "user" | "loop"; text: string; action: ChatAction | null; meta: MessageMeta | null; at: number;
  /** Loop's: what it changed, and what it looked up on the way. */
  changes?: ChatChange[] | null; steps?: string[] | null;
  /** Loop's, when 思考 was on: what it thought, in order with its lookups. */
  thinking?: ThinkingShown | null;
  /** Model-generated inline visualization, rendered in a sandboxed iframe. */
  widget?: string | null;
  images?: string[] | null;
}
export interface SkillUsage {
  firstSeenAt: number; lastUsedAt: number | null; idleDays: number;
  total: number; calls7d: number; calls30d: number;
}
/** A skill for the chat model, picked with「/」(skills/conversation/<group>/). */
export interface AiSkill {
  id: string; name: string; description: string; icon: string; tools: string[]; source: "builtin" | "user" | "plugin"; path: string;
  /** Switched on: only enabled ones show in「/」and are used by Loop. */
  enabled: boolean;
  /** The plugin it came with (empty for the user's own and the bundled ones). */
  origin?: string;
  /** The full text (settings page only). */
  instructions?: string;
  usage?: SkillUsage;
}
/** Where to install an extension from: a path on this computer, a link, or pasted text. */
export interface InstallSource { kind: "path" | "url" | "text"; value: string }
/** One skill found in what the user picked, before anything is saved. */
export interface FoundSkill { id: string; name: string; description: string; icon: string; tools: string[]; files: number; bytes: number; scripts: string[]; exists: boolean }
export interface InstallPreview { token: string; skills: FoundSkill[]; warnings: string[]; plugin?: PluginView | null; pluginExists?: boolean }
/** A phone or account「@」ed in the chat box. */
export interface Mention { kind: "phone" | "account"; id: string; label: string }
/** One file going between the computer and a phone (互传记录). */
export interface Transfer {
  id: string; batch: string; phoneId: string; phoneName: string; direction: "up" | "down"; name: string;
  localPath: string; remotePath: string; size: number; done: number;
  status: "queued" | "running" | "done" | "failed" | "cancelled"; error: string;
  createdAt: number; startedAt: number | null; endedAt: number | null;
  /** A whole folder; `files` is how many files it holds. */
  folder: boolean; files: number; integrity?: string; attempt?: number;
}
export interface MigrationPreview {
  accounts: number; personas: number; phones: number; jobs: number; memories: number; skills: number;
  appVersion: string; schemaVersion: number; activeTasks: number;
}
export interface MigrationExport {
  path: string; accounts: number; personas: number; phones: number; jobs: number; memories: number; skills: number;
}
export interface MigrationImported {
  accounts: number; personas: number; phones: number; jobs: number; memories: number; skills: number; stoppedTasks: number;
}
/** One entry of a phone folder (手机 → 电脑 browser). */
export interface PhoneEntry { path: string; name: string; dir: boolean; size: number; modified: number; kind: "image" | "video" | "doc" | "folder" }
/** What the 手机 page shows about a device (adb probe). */
export interface AppInfo { package: string; name: string; region: string; version: string; skills: string[]; verifiedRange: string; verified: boolean | null }
export interface DeviceInfo {
  brand: string; model: string; marketName: string; android: string; sdk: number; rom: string; locale: string; timezone: string; carrier: string;
  battery: number | null; charging: boolean; storageTotal: number | null; storageFree: number | null; screen: string; network: "" | "wifi" | "cellular" | "ethernet"; apps: AppInfo[];
  /** Global HTTP proxy "host:port" ("" = none), Wi‑Fi address and network name. */
  proxy: string; localIp: string; wifiName: string;
}
/** An app the user installed on a phone. */
export interface PhoneApp { package: string; name: string; version: string }
export interface AppAbility {
  id: string; name: string; version: string; steps: number; source: "local" | "user" | "maintainer" | "public" | "saved" | "demonstration" | "exploration";
  verified: boolean; verifiedAt: number | null; verifiedApp: string | null; trial: string | null;
}
export interface AppKnowledge {
  app: string; version: string; scope: string; profiles: number; paths: number; pages: number;
  recent?: { eligible: number; completed: number; tasks: { name: string; tasks: number; passed: number; independent: number }[] };
  covered: number; templates: number; attempts: number; independent: number; skills: AppAbility[];
}
/** A phone as adb sees it right now (`list_devices`). `state`: device | unauthorized | offline | absent (known but not connected) … */
export interface LiveDevice { serial: string; online: boolean; model: string | null; state: string; transport?: string }
/** One step of 连接排查. */
export interface DiagCheck { key: string; title: string; status: "ok" | "warn" | "fail" | "skip"; detail: string; fix: string[] }
export interface TextChange { atMs: number; kind: "added" | "removed" | "changed"; text: string; previous?: string }
export interface WatchSpec { package: string; region: number[]; durationMs: number; intervalMs: number; until?: string }
/** 交代给它的事: 日常 (jobs), what is waiting or going (runs), accounts Loop paused. */
export interface ReplyRule { questions: string[]; answer: string }
export interface JobTask { originThread?: string | null; replyRules?: ReplyRule[]; id: string; accountId: string; handle: string; phoneId: string; skillId: string; schedule: string; trust: string; enabled: boolean; nextAt: number | null; lastAt: number | null; runs30d: number; ok30d: number; params: any }
export interface RunTask { originThread?: string | null; id: string; jobId: string | null; accountId: string | null; handle: string | null; phoneId: string; skillId: string; status: "queued" | "yielded" | "waiting" | "running"; held: boolean; manual: boolean; plannedAt: number | null; startedAt: number | null; blocked: string | null }
export interface OneOff { id:string; accountId:string|null; phoneId:string; threadId:string; title:string; question?:string|null; publication?:boolean; status:PhoneTask["status"]|"queued"; createdAt:number }
export interface Assigned { oneOffs?:OneOff[]; jobs: JobTask[]; upcoming: RunTask[]; paused: { id: string; handle: string; note: string }[] }
/** What removing a phone / account would touch. */
export interface Footprint { accounts: string[]; runs: number; snapshots: number; memories: number; contents: number; busy: boolean }

export interface Price { input: number; cachedInput: number; output: number }
export type Protocol = "openai" | "anthropic";
export type JsonMode = "object" | "schema" | "none";
export interface RouteCfg { provider: string; model: string; protocol: Protocol; json: JsonMode; price: Price }
export interface ProviderInput { id: string; name: string; baseUrl: string; apiKey: string | null; builtin: string }
export interface CapView { id: "chat" | "phone" | "computer" | "reply" | "caption" | "locate" | "sma_text" | "sma_vision" | "sma_image"; label: string; hint: string; vision: boolean; route: RouteCfg | null; configured: boolean }
export interface ProviderView { name: string; baseUrl: string; builtin: string; auth: string; keySet: boolean; keyHint: string; /** Loop 官方: the account whose key this is (not editable). */ managedBy?: string | null }
export interface BuiltinProvider { id: string; name: string; baseUrl: string; protocol: Protocol; json: JsonMode; modelsUrl: string; keyUrl: string; note: string }
export interface SettingsView {
  path: string; caps: CapView[]; locateOverride: boolean; providers: Record<string, ProviderView>; catalog: BuiltinProvider[];
  vmaos: { configured: boolean; accessKey: string };
  /** Which loop runs the 对话. */
  harness?: "loop" | "pi" | "ai-sdk";
  phoneAgentRuntime?: "legacy-engine" | "alma-mcp"; phoneAgentRuntimeReady?: boolean;
  /** Global web gate for background research. Each plan must opt in separately. */
  webResearch?: boolean;
  almaSkills?: any; almaHooks?: any; almaHooksPath?: any; almaMcpServers?: any;
}
export interface PhoneEngineSettingsView {
  enabled: boolean; source: "settings" | "file"; routesPath: string | null;
  screenshots: boolean; error: string | null;
}
/** 空闲学习：手机空闲时自动只读复验旧流程（设置 → 模型 → 空闲学习）。 */
export interface IdleLearningConfig {
  enabled: boolean; maxPerWindow: number; dailyLimit: number; dailyCostCny: number; dailyMinutes: number; staleDays: number | null;
}
export interface LearnedItem {
  id: number; at: number; phoneId: string; app: string; playbookId: string; taskText: string; reasons: string[];
  outcome: string; change: string; costCny: number; durationMs: number;
}
export type ExplorationRequest = { action: "queue"; scope: string; request: string } | { action: "cancel"; id: number };
export interface IdleLearningView {
  exploration: {
    choices: { scope: string; label: string }[];
    pending: { id: number; scope: string; running: boolean; expires?: number } | null;
  };
  config: IdleLearningConfig; todayStart: number;
  usage: { count: number; costCny: number; minutes: number };
  /** 今天还能再跑几条；null = 没设上限 */
  remainingToday: number | null;
  /** 今天的复验记录，新的在前 */
  learned: LearnedItem[];
}

export interface TaskReport {
  schema: 1;
  id: string;
  appHash: string;
  appVersion: string | null;
  loopVersion: string | null;
  outcome: string;
  steps: { operation: string; result: string; changed: boolean; ms: number; source: string }[];
}
export interface ReportPreview { report: TaskReport; digest: string; previewedAt: number }
export interface ReportReceipt { id: string; receivedAt: number; expiresAt: number; training: boolean }
export interface ReportRun { key: string; at: number; outcome: string; steps: number }
export type ReportRequest = { op:"list"; scope:string } | { op:"preview"; scope:string; key:string }
  | { op:"submit"; scope:string; key:string; preview:ReportPreview; training:boolean } | { op:"history" } | { op:"withdraw"; id:string };
export type FeedbackMode = "off" | "receive" | "aggregate" | "samples";
export interface LearningFeedback {
  canErase: boolean;
  erasePending: boolean;
  destination: string;
  idleEnabled: boolean;
  scope: string;
  mode: FeedbackMode;
  sinceMs: number | null;
  partitions: { scope: string; phone: string; app: string; lastSync: number | null; failed: boolean; pending: number }[];
}

function desktopSetting<T>(command: string, args?: Record<string, unknown>) {
  if (getTransport() !== tauriTransport) return Promise.reject(new Error("请在电脑上修改手机设置"));
  return invoke<T>(command, args);
}
export interface ModelInfo { id: string; protocol?: Protocol | null; price?: Price | null; priceFrom?: "list" | "ref" | null }
export type SmaTool = "python" | "node" | "npm" | "wheel" | "sma" | "appium" | "driver" | "java" | "adb";
export type SmaPick = "python" | "node" | "wheel" | "scripts";
export interface SmaSpec { id: string; title: string; app: string; platform: string; intent: string; needs: string[]; gates: string[]; browse: boolean }
export function setSmaSpecs(specs: SmaSpec[]): void { smaSpecTitles.clear(); for (const spec of specs) smaSpecTitles.set(`sma.${spec.id}`, `SMA · ${spec.title}`); }
const smaSpecTitles = new Map<string, string>();
export interface SmaEnvState {
  phoneSetup?: Record<string, { id: string; name: string; status: "checking" | "installing" | "ready" | "error"; error?: string }>;
  revision: number;
  phase: "" | "checking" | "installing" | "done" | "error" | "cancelled";
  stage: string;
  error: string | null;
  tools: Partial<Record<SmaTool, { version: string; path: string | null }>>;
  canInstall: boolean;
  doctor: boolean | null;
  scripts: string[];
  bundleVersion: string | null;
  bundleSource: "bundle" | "legacy" | null;
  ready: boolean;
  installDir: string;
}
export interface CodexState { phase: "missing" | "downloading" | "extracting" | "verifying" | "ready" | "error"; path: string | null; version: string | null; downloaded: number | null; total: number | null; error: string | null; installDir: string; packageUrl: string; os: "darwin" | "windows" | "linux"; arch: "arm64" | "x64" }
export interface AdbState {
  phase: "idle" | "checking" | "found" | "missing" | "downloading" | "extracting" | "verifying" | "error";
  path: string | null; version: string | null; source: "loop" | "custom" | "system" | null;
  downloaded: number | null; total: number | null; error: string | null; failedStep: "download" | "extract" | "verify" | null;
  dismissed: boolean; installDir: string; urls: string[]; os: "darwin" | "windows" | "linux";
}

export interface PhoneFile { path: string; name: string; size: number; modified: number; kind: "image" | "video" | "doc" }

/** 示范给它看: one recorded step (loop-core teach.rs `TaughtStep`). */
export interface TaughtStep { kind: string; label: string; intent: string; text?: string; sure: boolean; package?: string }
export interface TeachState { phoneId: string | null; serial: string | null; startPackage: string | null; steps: TaughtStep[]; ready: boolean; searchCandidate?: boolean }
export type TeachEvent =
  | { t: "tap"; x: number; y: number; long?: boolean }
  | { t: "swipe"; x1: number; y1: number; x2: number; y2: number }
  | { t: "text"; text: string }
  | { t: "key"; key: "back" | "home" | "recents" | "enter" | "backspace" };

export const loop = {
  migrationExport: () => invoke<MigrationExport | null>("loop_migration_export"),
  migrationPreview: () => invoke<MigrationPreview | null>("loop_migration_preview"),
  migrationApply: () => invoke<MigrationImported>("loop_migration_apply"),
  teachStart: (phoneId: string, expectedApp?: string, accountId?: string) => invoke<TeachState>("loop_teach_start", { phoneId, expectedApp, accountId }),
  teachSearch: () => desktopSetting<void>("loop_teach_search", {}),
  appKnowledge: (phoneId: string, app: PhoneApp, locale: string, accountId?: string) =>
    desktopSetting<AppKnowledge>("loop_app_knowledge", { phoneId, package: app.package, version: app.version, locale, accountId }),
  verifyNavigation: (phoneId: string, data: AppKnowledge, skill: AppAbility, requestId: string, accountId?: string) =>
    desktopSetting<string>("loop_verify_navigation", { request: { phoneId, package: data.app, scope: data.scope, accountId,
      version: data.version, requestId, trial: { playbookId: skill.trial, skillId: skill.id, version: skill.version } } }),
  teachEvent: (event: TeachEvent) => invoke<TeachState>("loop_teach_event", { event }),
  teachUndo: () => invoke<TeachState>("loop_teach_undo"),
  teachState: () => invoke<TeachState>("loop_teach_state"),
  teachFinish: (title: string) => invoke<string>("loop_teach_finish", { title }),
  teachSave: (yaml: string) => invoke<string>("loop_teach_save", { yaml }),
  teachCancel: () => invoke("loop_teach_cancel"),
  chatRuns: (threadId: string) => invoke<string[]>("loop_chat_runs", { threadId }),
  chatModes: (threadId: string, modes?: ChatModes) => invoke<ChatModes>("loop_chat_modes", { threadId, modes }),
  chatStop: (threadId: string) => invoke<void>("loop_chat_stop", { threadId }),
  chatQueueAction: (threadId: string, key: string, action: "insert" | "remove") =>
    invoke<void>("loop_chat_queue_action", { threadId, key, action }),
  chatInflight: (threadId: string) => invoke<ChatInflight | null>("loop_chat_inflight", { threadId }),
  setQuality: (phoneId: string, quality: string) => invoke("loop_set_quality", { phoneId, quality }),
  cloudStatus: () => invoke<{ configured: boolean; accessKey: string; path: string }>("loop_cloud_status"),
  settings: () => invoke<SettingsView>("loop_settings"),
  almaRuntimeCatalog: () => invoke<{ skills: any; hooks: any; hooksPath: any; mcpServers: any }>("loop_alma_runtime_catalog"),
  almaSyncSkills: () => invoke<{ enabled: string[]; pending: string[] }>("loop_alma_sync_skills"),
  almaImportPluginMcps: () => invoke<{ imported: string[]; skipped: string[] }>("loop_alma_import_plugin_mcps"),
  almaImportPlugins: () => invoke<{ imported: string[]; skipped: string[] }>("loop_alma_import_plugins"),
  setHarness: (harness: "pi" | "ai-sdk") => invoke<SettingsView>("loop_set_harness", { harness }),
  setWebResearch: (enabled: boolean) => invoke<SettingsView>("loop_set_web_research", { enabled }),
  phoneEngineSettings: () => desktopSetting<PhoneEngineSettingsView>("loop_phone_engine_settings"),
  setPhoneAgentRuntime: (runtime: "legacy-engine" | "alma-mcp") => desktopSetting<SettingsView>("loop_set_phone_agent_runtime", { runtime }),
  setPhoneEngine: (enabled: boolean, routesPath: string | null, acknowledged: boolean) =>
    desktopSetting<PhoneEngineSettingsView>("loop_set_phone_engine", { enabled, routesPath, acknowledged }),
  savePhoneModel: (route: RouteCfg, provider: ProviderInput, shareUiTree: boolean, screenshots: boolean) =>
    desktopSetting<SettingsView>("loop_save_phone_model", { route, provider, shareUiTree, screenshots }),
  resetLocate: () => desktopSetting<SettingsView>("loop_reset_locate"),
  experience: (enabled?: boolean) => desktopSetting<{enabled:boolean;destination:string;lastSent:number|null;failed:boolean}>("loop_experience", {enabled:enabled ?? null}),
  idleExplore: (request: ExplorationRequest) => desktopSetting<IdleLearningView>("loop_idle_explore", { request }),
  idleLearning: () => desktopSetting<IdleLearningView>("loop_idle_learning"),
  learningFeedback: (change?: { scope: string; mode: FeedbackMode; expectedSince: number | null }) =>
    desktopSetting<LearningFeedback>("loop_learning_feedback", { change: change ?? null }),
  taskDiagnostic: (destination: string, operation: ReportRequest) =>
    desktopSetting<{ recent?: ReportRun[]; preview?: ReportPreview; history?: ReportReceipt[]; expiresAt?: number }>(
      "loop_task_diagnostic", { destination, operation }),
  eraseFeedback: (expectedSince: number | null) => desktopSetting<string>("loop_erase_feedback", { expectedSince }),
  setIdleLearning: (config: IdleLearningConfig) =>
    desktopSetting<IdleLearningView>("loop_set_idle_learning", { config }),
  saveModel: (cap: Exclude<CapView["id"], "phone">, route: RouteCfg, provider: ProviderInput) =>
    cap === "locate" ? desktopSetting<SettingsView>("loop_save_model", { cap, route, provider })
      : invoke<SettingsView>("loop_save_model", { cap, route, provider }),
  listModels: (providerId: string, baseUrl: string, protocol: string, apiKey: string | null) => invoke<ModelInfo[]>("loop_list_models", { providerId, baseUrl, protocol, apiKey }),
  smaSpecs: () => invoke<SmaSpec[]>("loop_sma_specs"),
  smaEnvState: () => desktopSetting<SmaEnvState>("loop_sma_env_state"),
  smaEnvCheck: () => desktopSetting<void>("loop_sma_env_check"),
  smaEnvInstall: () => desktopSetting<void>("loop_sma_env_install"),
  smaEnvCancel: () => desktopSetting<void>("loop_sma_env_cancel"),
  smaEnvUse: (key: SmaPick) => desktopSetting<void>("loop_sma_env_use", { key }),
  adbState: () => invoke<AdbState>("loop_adb_state"),
  codexStatus: () => desktopSetting<CodexState>("loop_codex_status"),
  codexProbe: () => desktopSetting<CodexState>("loop_codex_probe"),
  codexInstall: () => desktopSetting<void>("loop_codex_install"),
  codexCancel: () => desktopSetting<void>("loop_codex_cancel"),
  adbCheck: () => invoke<AdbState>("loop_adb_check"),
  adbInstall: () => invoke("loop_adb_install"),
  adbCancel: () => invoke("loop_adb_cancel"),
  adbUse: (path: string) => invoke<AdbState>("loop_adb_use", { path }),
  adbDismiss: (dismissed: boolean) => invoke("loop_adb_dismiss", { dismissed }),
  adbOpenDir: () => invoke("loop_adb_open_dir"),
  setCloudKeys: (accessKey: string, secretKey: string) => invoke("loop_set_cloud_keys", { accessKey, secretKey }),
  addCloudPhone: (phoneCode: string, region: string, name: string) => invoke<string>("loop_add_cloud_phone", { phoneCode, region, name }),
  cloudTicket: (phoneCode: string) => invoke<{ signalServerUrl: string; roomId: string; token: string; turnServerUris?: string[]; expiresAt?: string }>("loop_cloud_ticket", { phoneCode }),
  closeCloudPhone: (phoneCode: string) => invoke("loop_close_cloud_phone", { phoneCode }),
  filesToPhone: (serial: string, files: string[]) => invoke<string[]>("loop_files_to_phone", { serial, files }),
  phoneFiles: (serial: string) => invoke<PhoneFile[]>("loop_phone_files", { serial }),
  phoneFilePreview: (serial: string, path: string, large=false) => invoke<[string, number]>("loop_phone_file_preview", { serial, path, large }),
  filesFromPhone: (serial: string, paths: string[]) => invoke<string[]>("loop_files_from_phone", { serial, paths }),
  clipToPhone: (serial: string, text: string, paste: boolean) => invoke("loop_clip_to_phone", { serial, text, paste }),
  clipFromPhone: (serial: string, pressCopy: boolean) => invoke<string | null>("loop_clip_from_phone", { serial, pressCopy }),
  live: () => invoke<LiveView[]>("loop_live"),
  posts: () => invoke<PostRow[]>("loop_posts"),
  calendar: (from: number) => invoke<CalItem[]>("loop_calendar", { from }),
  threads: () => invoke<ThreadView[]>("loop_threads"),
  threadFlag: (threadId: string, flag: ThreadFlag, value: boolean) => invoke<void>("loop_thread_flag", { threadId, flag, value }),
  projects: () => invoke<ProjectView[]>("loop_projects"),
  projectCreate: (name: string, description: string) => invoke<string>("loop_project_create", { name, description }),
  projectUpdate: (id: string, name: string, description: string) => invoke("loop_project_update", { id, name, description }),
  projectDelete: (id: string) => invoke("loop_project_delete", { id }),
  threadProject: (threadId: string, projectId: string | null) => invoke("loop_thread_project", { threadId, projectId }),
  messages: (threadId: string) => invoke<MessageView[]>("loop_messages", { threadId }),
  newThread: (title: string, refs: string[]) => invoke<string>("loop_new_thread", { title, refs }),
  mergeThreads: (source:string, target:string) => invoke("loop_merge_threads", {source,target}),
  deleteThread: (threadId: string) => invoke("loop_delete_thread", { threadId }),
  almaImportThreadHistory: (threadId: string) => invoke<{ threads: { imported: number; skipped: number } }>("loop_alma_import_thread_history", { threadId }),
  almaImportThreadHistories: (threadIds: string[]) => invoke<Array<{ threadId: string; status: "imported" | "skipped" | "error"; reason?: string; error?: string; batchId: string }>>("loop_alma_import_thread_histories", { threadIds }),
  almaImportThreadMemories: (threadId: string) => invoke<{ threadId: string; imported: number; skipped: number; source: string }>("loop_alma_import_thread_memories", { threadId }),
  almaImportThreadAttachments: (threadId: string) => invoke<{ threadId: string; imported: number; skipped: number; errors: Array<{ path: string; error: string }>; source: string }>("loop_alma_import_thread_attachments", { threadId }),
  almaAttachmentSyncStatus: (threadId: string) => invoke<Array<{ messageId: string; localPath: string; almaFilename?: string; almaFilePath?: string; size?: number; status: "imported" | "error"; error?: string; syncedAt: number }>>("loop_alma_attachment_sync_status", { threadId }),
  almaHistoryMigrationPlan: () => invoke<Array<{ threadId: string; title: string; messageCount: number; attachmentCount: number; attachmentsPending: boolean; historyDigest: string; attachmentDigest: string; syncedAttachmentDigest?: string; project?: { id: string; name: string; description: string } | null; projectDigest: string; almaId?: string; scope?: string; syncedMessageCount?: number; syncedDigest?: string; syncedAt?: number; syncedProjectId?: string; syncedProjectDigest?: string; needsSync: boolean }>>("loop_alma_history_migration_plan"),
  almaHistoryMigrationProgress: (batchId: string) => invoke<Array<{ threadId: string; status: "pending" | "imported" | "skipped" | "error"; error?: string; updatedAt: number }>>("loop_alma_history_migration_progress", { batchId }),
  almaHistoryMigrationRecovery: (batchId: string) => invoke<{ batchId: string; total: number; imported: number; skipped: number; retry: Array<{ threadId: string; status: "pending" | "error"; error?: string; updatedAt: number }>; complete: boolean }>("loop_alma_history_migration_recovery", { batchId }),
  almaHistoryMigrationRetry: (batchId: string) => invoke<Array<{ threadId: string; status: "imported" | "error"; error?: string; batchId: string }>>("loop_alma_history_migration_retry", { batchId }),
  almaPhoneReceipts: (threadId: string) => invoke<Array<{ id: string; tool: string; operation: string; evidence: unknown; createdAt: number; phoneTaskId?: string }>>("loop_alma_phone_receipts", { threadId }),
  confirmPlan: (plan: {messageId: string; threadId: string; cancel: boolean; extra: boolean; steps: ReviewedStep[]; prior: string[]}) =>
    invoke<NonNullable<ChatAction["submissions"]>>("loop_confirm_plan", { plan }),
  actionDone: (messageId: string) => invoke("loop_action_done", { messageId }),
  /** Undo change `index` of a Loop answer; returns its label. */
  resolveGoal:(messageId:string,index:number,accept:boolean)=>invoke<void>("loop_resolve_goal",{messageId,index,accept}),
  chatUndo: (messageId: string, index: number) => invoke<string>("loop_chat_undo", { messageId, index }),
  chat: (threadId: string, text: string, opts: { speech?: import("./desktop/voice").SpeechTiming; modes?: ChatModes; projectId?: string; mentions?: Mention[]; skills?: string[]; files?: string[]; uploads?: ChatUpload[]; streamKey?: string; thinking?: ThinkLevel | null } = {}) =>
    invoke<{ threadId: string; messageId: string; replyStatus?: "replied" | "failed" | "stopped" | "quiet" | "inserted" | "removed"; text: string; action: ChatAction | null; widget?: string | null }>(opts.uploads?.length ? "loop_chat_upload" : "loop_chat", {
      threadId, projectId: opts.projectId ?? null, text, mentions: (opts.mentions ?? []).map(({ kind, id }) => ({ kind, id })), skills: opts.skills ?? [], files: opts.files ?? [],
      uploads: opts.uploads ?? [],
      ...(opts.speech ? { speech: opts.speech } : {}), modes: opts.modes, streamKey: opts.streamKey ?? null, thinking: opts.thinking ?? null,
    }),
  chatSkills: () => invoke<AiSkill[]>("loop_chat_skills"),
  /** What the 对话's model can do about 思考 (for the switch). */
  chatThinking: () => invoke<ThinkingCaps>("loop_chat_thinking"),
  openSkillsDir: () => invoke<string>("loop_open_skills_dir"),
  /** Every chat skill with its switch and full text (settings page). */
  skillsAll: (summaryOnly = false) => invoke<AiSkill[]>("loop_skills_all", { summaryOnly }),
  skillSetEnabled: (id: string, enabled: boolean) => invoke("loop_skill_set_enabled", { id, enabled }),
  skillDelete: (id: string) => invoke("loop_skill_delete", { id }),
  /** Step one of installing: look inside, save nothing. */
  skillInstallPreview: (source: InstallSource) => invoke<InstallPreview>("loop_skill_install_preview", { source }),
  /** Step two: save the picked ones; returns their ids. */
  skillInstallCommit: (token: string, ids: string[], overwrite: boolean) => invoke<string[]>("loop_skill_install_commit", { token, ids, overwrite }),
  skillInstallCancel: (token: string) => invoke("loop_skill_install_cancel", { token }),
  // MCP: servers the user added (the 对话 uses their tools; writing and running ask first)
  mcpList: () => invoke<McpList>("loop_mcp_list"),
  /** Pasted JSON (mcpServers) or a command line → what it describes. Nothing saved or run. */
  mcpParse: (text: string) => invoke<{ name: string; server: McpServerInput }[]>("loop_mcp_parse", { text }),
  /** `approve`: the user read the command and said yes to running it. */
  mcpSave: (name: string, server: McpServerInput, approve: boolean) => invoke("loop_mcp_save", { name, server, approve }),
  mcpRemove: (name: string) => invoke("loop_mcp_remove", { name }),
  mcpSetEnabled: (name: string, enabled: boolean) => invoke("loop_mcp_set_enabled", { name, enabled }),
  mcpSetScope: (name: string, scope: "chat" | "errand", on: boolean) => invoke("loop_mcp_set_scope", { name, scope, on }),
  mcpApprove: (name: string) => invoke("loop_mcp_approve", { name }),
  mcpSetToolLevel: (name: string, tool: string, level: RiskLevel | "") => invoke("loop_mcp_set_tool_level", { name, tool, level }),
  mcpTest: (name: string) => invoke<McpTest>("loop_mcp_test", { name }),
  mcpRestart: (name: string) => invoke("loop_mcp_restart", { name }),
  extApprove: (id: string, decision: ApprovalAnswer) => invoke("loop_ext_approve", { id, decision }),
  almaApprove: (id: string, action: string, reason?: string) => invoke("alma_approve", { id, action, reason: reason ?? null }),
  permissionRemove: (server: string, tool: string) => invoke("loop_permission_remove", { server, tool }),
  auditTail: (n = 100) => invoke<AuditRow[]>("loop_audit_tail", { n }),
  auditClear: () => invoke("loop_audit_clear"),
  // 插件, Hook, 导入
  pluginsList: () => invoke<PluginView[]>("loop_plugins_list"),
  pluginInstallCommit: (token: string, overwrite: boolean) => invoke<PluginView>("loop_plugin_install_commit", { token, overwrite }),
  pluginSetEnabled: (id: string, enabled: boolean) => invoke("loop_plugin_set_enabled", { id, enabled }),
  pluginSetChat: (id: string, on: boolean) => invoke("loop_plugin_set_chat", { id, on }),
  pluginSetErrand: (id: string, on: boolean) => invoke("loop_plugin_set_errand", { id, on }),
  pluginApprove: (id: string) => invoke("loop_plugin_approve", { id }),
  pluginRemove: (id: string) => invoke("loop_plugin_remove", { id }),
  hooksList: () => invoke<HooksList>("loop_hooks_list"),
  /** `id` empty = a new one. `approve`: the user read the command and said yes to running it. */
  hookSave: (hook: HookDef, approve: boolean) => invoke<string>("loop_hook_save", { hook, approve }),
  hookRemove: (id: string) => invoke("loop_hook_remove", { id }),
  hookSetEnabled: (id: string, enabled: boolean) => invoke("loop_hook_set_enabled", { id, enabled }),
  hookApprove: (id: string) => invoke("loop_hook_approve", { id }),
  /** What Claude Code has on this computer (only looked at). */
  importScan: () => invoke<ClaudeScan>("loop_import_scan"),
  importCommit: (picks: { kind: ImportKind; id: string }[]) => invoke<{ done: string[]; failed: { kind: string; id: string; error: string }[] }>("loop_import_commit", { picks }),
  errands: (threadId: string) => invoke<PhoneTask[]>("loop_errands", { threadId }),
  computerTasks: (threadId: string) => invoke<ComputerTask[]>("loop_computer_tasks", { threadId }),
  computerTaskStop: (id: string) => invoke("loop_computer_task_stop", { id }),
  computerQuestionAnswer: (id: string, text: string) => invoke("loop_computer_question_answer", { id, text }),
  almaQuestionAnswer: (id: string, action: string, answers?: any[]) => invoke("alma_question_answer", { id, action, answers: answers ?? null }),
  threadPlan: (threadId: string) => invoke<PlanStep[]>("loop_thread_plan", { threadId }),
  errandStart: (messageId: string) => invoke<string>("loop_errand_start", { messageId }),
  decide: (askId: string, threadId: string, text: string) =>
    invoke<{ threadId: string; messageId: string; text: string; pendingDecision: boolean }>("loop_decide", { askId, threadId, text }),
  errandAnswer: (id: string, text: string) => invoke("loop_errand_answer", { id, text }),
  errandContinue: (id: string) => invoke("loop_errand_continue", { id }),
  errandStop: (id: string) => invoke("loop_errand_stop", { id }),
  errandSaveSkill: (id: string, messageId?: string) => invoke<{ id: string; title: string }>("loop_errand_save_skill", { id, messageId }),
  renamePhone: (phoneId: string, name: string) => invoke("loop_rename_phone", { phoneId, name }),
  renameAccount: (accountId: string, handle: string) => invoke("loop_rename_account", { accountId, handle }),
  footprint: (kind: "phone" | "account", id: string) => invoke<Footprint>("loop_footprint", { kind, id }),
  removePhone: (phoneId: string, purge: boolean) => invoke("loop_remove_phone", { phoneId, purge }),
  removeAccount: (accountId: string, purge: boolean) => invoke("loop_remove_account", { accountId, purge }),
  transferSend: (phoneId: string, files: string[]) => invoke<Transfer[]>("loop_transfer_send", { phoneId, files }),
  transferPull: (phoneId: string, files: { path: string; size: number; dir?: boolean }[], stage=false) => invoke<Transfer[]>("loop_transfer_pull", { phoneId, files, stage }),
  transfers: (limit?: number, phoneId?: string) => invoke<Transfer[]>("loop_transfers", { limit, phoneId }),
  transferRetry: (id: string) => invoke<Transfer>("loop_transfer_retry", { id }),
  transferCancel: (id: string) => invoke("loop_transfer_cancel", { id }),
  /** Clears one phone's finished records. */
  transferClear: (phoneId: string) => invoke<number>("loop_transfer_clear", { phoneId }),
  phoneLs: (phoneId: string, path: string) => invoke<PhoneEntry[]>("loop_phone_ls", { phoneId, path }),
  phoneInfo: (phoneId: string) => invoke<DeviceInfo>("loop_phone_info", { phoneId }),
  deviceHealth: (phoneId:string,action="status",app?:string) => invoke<DeviceHealth>("loop_device_health",{phoneId,action,app}),
  deviceEvents: (filters:{kind?:string;phoneId?:string;accountId?:string;app?:string;since?:number}={}) =>
    invoke<{items:DeviceEvent[];more:boolean;missed:boolean;next:number}>("loop_device_events",filters),
  resolveSubmit: (phoneId:string,runId:string,done:boolean)=>invoke<void>("loop_review_submit",{phoneId,runId,done}),
  diagnose: (serial: string) => invoke<DiagCheck[]>("loop_diagnose", { serial }),
  diagnoseApp: (phoneId: string, pkg: string, requestId: string) => desktopSetting<DiagCheck[]>("loop_diagnose_app", { phoneId, package: pkg, requestId }),
  stopDiagnosis: (requestId: string) => desktopSetting<void>("loop_stop_diagnosis", { requestId }),
  phoneSpeech: (serial: string, requestId: string) => desktopSetting<void>("loop_phone_speech", { serial, requestId }),
  watchApp: (phoneId: string, requestId: string, spec: WatchSpec) =>
    desktopSetting<{frames: number; changes: number; matched: boolean}>("loop_watch_app", { phoneId, requestId, spec }),
  rebootPhone: (phoneId: string) => invoke("loop_reboot_phone", { phoneId }),
  phoneApps: (phoneId: string) => invoke<PhoneApp[]>("loop_phone_apps", { phoneId }),
  loginApps: (phoneId: string) => invoke<Pick<PhoneApp, "package" | "name">[]>("loop_login_apps", { phoneId }),
  socialApp: (phoneId: string, platform: string, action: "check" | "open" | "store") =>
    invoke<boolean>("loop_social_app", { phoneId, platform, action }),
  installApk: (phoneId: string, path: string) => invoke<string>("loop_install_apk", { phoneId, path }),
  uninstallApp: (phoneId: string, pkg: string) => invoke("loop_uninstall_app", { phoneId, package: pkg }),
  /** host empty = turn the proxy off. Returns the proxy now set ("" = none). */
  setPhoneProxy: (phoneId: string, host: string, port: number | null) => invoke<string>("loop_set_phone_proxy", { phoneId, host: host || null, port }),
  /** 保存为 Markdown: text to a path picked in the save dialog (.md / .txt / .csv). Returns the path. */
  saveText: (path: string, text: string) => invoke<string>("loop_save_text", { path, text }),
  /** 保存为 Word: the Markdown as a .docx at a path picked in the save dialog. Returns the path. */
  saveDocx: (path: string, markdown: string) => invoke<string>("loop_save_docx", { path, markdown }),
  phonePower: (serial: string, long = false) => invoke("loop_phone_power", { serial, long }),
  openLogs: () => invoke<string>("loop_open_logs"),
  cleanupHistory: (action: HistoryAction) => invoke<TaskHistory>("loop_cleanup_history", { action }),
  cleanupScan: () => invoke<CleanupListing[]>("loop_cleanup_scan"),
  cleanupOpen: (folder: CleanupFolder, id?: string) => invoke<void>("loop_cleanup_open", { folder, id }),
  cleanupDelete: (folder: CleanupFolder, ids: string[]) =>
    invoke<{count: number; bytes: number; failed: number}>("loop_cleanup_delete", { folder, ids }),
  usbToWifi: (serial: string) => invoke<string>("loop_usb_to_wifi", { serial }),
  pairWireless: (address: string, code: string) => desktopSetting<void>("loop_pair_wireless", { address, code }),
  assigned: (accountId: string | null, phoneId: string | null) => invoke<Assigned>("loop_assigned", { accountId, phoneId }),
  holdRun: (runId: string, held: boolean) => invoke("loop_hold_run", { runId, held }),
  cancelRun: (runId: string) => invoke("loop_cancel_run", { runId }),
  delayRun: (runId: string, at: number) => invoke("loop_delay_run", { runId, at }),
  planRun: (accountId: string, skillId: string, at: number) => invoke<string>("loop_plan_run", { accountId, skillId, at }),
  setJobEnabled: (jobId: string, enabled: boolean) => invoke("loop_set_job_enabled", { jobId, enabled }),
  setJobSchedule: (jobId: string, schedule: string) => invoke("loop_set_job_schedule", { jobId, schedule }),
  deleteJob: (jobId: string) => invoke("loop_delete_job", { jobId }),
  /** 存成流程 的名字（含已删除的，运行记录里还要用）。 */
  skillTitles: () => invoke<{ id: string; title: string; removed: boolean }[]>("loop_skill_titles"),
  deleteSkill: (skillId: string) => invoke<{ jobs: number; runs: number }>("loop_delete_skill", { skillId }),
  runSkillNow: (skillId: string, phoneId: string, accountId: string | null, params: Record<string, string>) => invoke<string>("loop_run_skill_now", { skillId, phoneId, accountId, params }),
  resumeAccount: (accountId: string) => invoke("loop_resume_account", { accountId }),
  updateNow: () => invoke("loop_update_now"),
  updateState: () => invoke<UpdateState>("loop_update_state"),
  updateCheck: () => invoke<UpdateState>("loop_update_check"),
  updateConfirm: () => invoke("loop_update_confirm"),
  updateCancel: () => invoke("loop_update_cancel"),
  scheduledPosts: () => invoke<ScheduledPost[]>("loop_scheduled_posts"),
  schedulePosts: (copies:ScheduledCopy[],origin?:string) =>
    invoke<void>("loop_schedule_posts",{copies,origin}),
  cancelScheduledPost: (id:string) => invoke<void>("loop_cancel_scheduled_post",{id}),
  checkPost: (post: Post) => invoke<PostCheck>("loop_check_post", { post }),
  outputText: (threadId:string,path:string,taskId?:string) => invoke<string>("loop_output_text",{threadId,path,taskId}),
  workspaceMedia: (path?: string, work?: [string, number]) => invoke<string>("loop_workspace_media", {path, work}),
  localMediaPreview:(path:string)=>invoke<string>("loop_local_media_preview",{path}),
  publishPost: (post: Post, fingerprint: string, origin?:string) => invoke<PostReceipt[]>("loop_publish_post", { post, fingerprint, origin }),
  spaces: () => invoke<{ catalog: SpaceDef[]; installed: string[] }>("loop_spaces"),
  setSpace: (id: string, on: boolean) => invoke<string[]>("loop_set_space", { id, on }),
  skills: (space: string) => invoke<SkillCard[]>("loop_skills", { space }),
  assign: (accountId: string, skillId: string, schedule: string, trust: string | null, params: any, now: boolean) =>
    invoke<string>("loop_assign", { accountId, skillId, schedule, trust, params, now }),
  addPhone: (serial: string, region: string, name: string) => invoke<string>("loop_add_phone", { serial, region, name }),
  today: () => invoke<TodayView>("loop_today").then(normalizeToday),
  phones: () => invoke<PhoneView[]>("loop_phones"),
  accounts: () => invoke<AccountView[]>("loop_accounts"),
  account: (id: string) => invoke<AccountDetail>("loop_account", { id }),
  phoneRuns: (phoneId: string | null, since: number) => invoke<RunView[]>("loop_phone_runs", { phoneId, since }),
  trace: (runId: string) => invoke<TraceStep[]>("loop_trace", { runId }),
  stepShot: (path: string) => invoke<string>("loop_step_shot", { path }),
  patchSet: (id: string, status: "merged" | "rejected") => invoke<void>("loop_patch_set", { id, status }),
  testVision: () => invoke<{ answered: boolean; ok: boolean; model: string | null; ms: number; reason: string; costCny: number }>("loop_test_vision"),
  sendDraft: (reviewed: DraftView, text: string) => invoke("loop_send_draft", { id:reviewed.id, text, reviewed }),
  dropDraft: (reviewed: DraftView, reason?: string) => invoke("loop_drop_draft", { id:reviewed.id, reason, reviewed }),
  weeklyReview:()=>invoke<WeeklyReview>("loop_weekly_review"),
  desktopBookmark:(id:string,mark:boolean)=>invoke<void>("loop_desktop_bookmark",{id,mark}),
  closeAsk: (id: string, done: boolean) => invoke("loop_close_ask", { id, done }),
  takeover: (phoneId: string, take: boolean) => invoke("loop_takeover", { phoneId, take }),
  endSetup: (phoneId: string) => invoke("loop_takeover", { phoneId, take: false, temporary: true }),
  takeoverState: () => invoke<string[]>("loop_takeover_state"),
  /** 抢回: take a phone another screen (your phone, or this computer) is holding. */
  takeoverSteal: (phoneId: string) => invoke("loop_takeover_steal", { phoneId }),
  takeoverHolders: () => invoke<TakeoverHolder[]>("loop_takeover_holders"),
  /** 看画面 (a paired phone only): the STUN / TURN servers to build the connection with, credentials made for this phone. */
  rtcIce: () => invoke<{ iceServers: RTCIceServer[]; relayOnly: boolean }>("loop_rtc_ice"),
  /** Send a WebRTC offer, get the answer. Video and touch then go peer to peer. */
  rtcOpen: (phoneId: string, offer: string) => invoke<string>("loop_rtc_open", { phoneId, offer }),
  rtcClose: () => invoke("loop_rtc_close"),
  // 手机配对 (computer only; a phone cannot call these)
  mobileStatus: () => invoke<MobileStatus>("loop_mobile_status"),
  relayConfig: () => invoke<RelayConfig>("loop_relay_config"),
  /** Save and reconnect now. A blank field goes back to its default. */
  relaySave: (url: string, token: string, account: string) => invoke<void>("loop_relay_save", { url, token, account }),
  /** Start over: a new account and token, no paired phones. */
  relayReset: () => invoke<void>("loop_relay_reset"),
  pairStart: () => invoke<PairOffer>("loop_pair_start"),
  pairCancel: () => invoke("loop_pair_cancel"),
  pairPending: () => invoke<PairPending[]>("loop_pair_pending"),
  pairAnswer: (from: string, approve: boolean, filesOnly=false) => invoke<PairedDevice | null>("loop_pair_answer", { from, approve, filesOnly }),
  pairedDevices: () => invoke<PairedDevice[]>("loop_paired_devices"),
  pairRevoke: (deviceId: string) => invoke("loop_pair_revoke", { deviceId }),
  setReplyRules: (jobId: string, rules: ReplyRule[]) => invoke("loop_set_reply_rules", { jobId, rules }),
  setTrust: (jobId: string, trust: string) => invoke("loop_set_trust", { jobId, trust }),
  runJob: (jobId: string) => invoke<string>("loop_run_job", { jobId }),
  deleteMemory: (id: string) => invoke("loop_delete_memory", { id }),
  references: () => invoke<BusinessReference[]>("loop_references"),
  referenceSave: (doc: BusinessReference, original?: string) => invoke<string>("loop_reference_save", {doc, original: original ?? null}),
  referenceRemove: (doc: BusinessReference) => invoke("loop_reference_remove", {id:doc.id,revision:doc.revision}),
  referenceOriginal: (id:string) => invoke<string>("loop_reference_original", {id}),
  referenceExtract: (mediaType:string,data:string) => invoke<string>("loop_reference_extract", {mediaType,data}),
  memories: (scopes: string[], statuses: string[] = []) => invoke<Mem[]>("loop_memories", { scopes, statuses }),
  memoryPolicy: (change?: MemoryPolicy) => invoke<MemoryPolicy>("loop_memory_policy", { change: change ?? null }),
  memoryAdd: (scope: string, kind: string, text: string, validUntil?: string) => invoke<string>("loop_memory_add", { scope, kind, text, validUntil: validUntil ?? null }),
  memoryUpdate: (id: string, text: string) => invoke("loop_memory_update", { id, text }),
  memoryConfirm: (id: string) => invoke("loop_memory_confirm", { id }),
  memoryReject: (id: string) => invoke("loop_memory_reject", { id }),
  memoryHistory: (id: string) => invoke<{ at: number; by: string; op: string; reason: string }[]>("loop_memory_history", { id }),
  dreamLatest: () => invoke<DreamView | null>("loop_dream_latest"),
  dreamUndo: (id: string) => invoke<number>("loop_dream_undo", { id }),
  dreamNow: () => invoke<{ id: string; stats: DreamView["stats"] }>("loop_dream_now"),
  addMemory: (accountId: string, kind: string, text: string) => invoke("loop_add_memory", { accountId, kind, text }),
  flagStep: (runId: string, seq: number, reason: string, note: string) => invoke("loop_flag_step", { runId, seq, reason, note }),
  setAccountGoal: (accountId: string, goal: string) => invoke("loop_set_account_goal", { accountId, goal }),
  setPersona: (accountId: string, name: string, voice: string, rules: string[], bio?: string) => invoke("loop_set_persona", { accountId, name, voice, rules, bio }),
  changePersonaLinks: (accountId: string, personaId: string, changes: [string, string][]) =>
    invoke("loop_change_persona_links", { accountId, personaId, changes }),
  assignPersona: (accountId: string, personaId: string) => invoke("loop_assign_persona", { accountId, personaId }),
  setPublishZone: (accountId: string, country: string, zone: string) =>
    invoke<void>("loop_set_publish_zone", { accountId, country, zone }),
  setAccountTopic: (accountId: string, topic: string) => invoke("loop_set_account_topic", { accountId, topic }),
  addAccount: (serial: string, region: string, handle: string, persona: string, voice: string, rules: string[], platform = "xhs", personaId?: string) =>
    invoke<string>("loop_add_account", { serial, region, handle, persona, voice, rules, platform, personaId: personaId ?? null, deferRoutines: true }),
  refreshAccountProfile: (accountId: string) => invoke<string>("loop_refresh_account_profile", { accountId }),
  newPost: (accountId: string, brief: string, files: string[]) => invoke<any>("loop_new_post", { accountId, brief, files }),
  confirmPost: (draftId: string, title?: string, body?: string, at?: number) => invoke<any>("loop_confirm_post", { draftId, title, body, at }),
  cancelPost: (contentId: string) => invoke("loop_cancel_post", { contentId }),
  usage: () => invoke<any>("loop_usage"),
  // 账单与用量
  billing: () => invoke<BillingView>("loop_billing"),
  setBudget: (budget: Budget) => invoke("loop_set_budget", { budget }),
  // Loop 账号 (fast-sso)
  me: () => invoke<AccountState>("loop_me"),
  accountDocuments: () => invoke<{ termsVersion: string; privacyVersion: string }>("loop_account_documents"),
  registerStart: (identifier: string, accepted: boolean) => invoke<{ challengeId: string; channel: string; maskedIdentifier: string; resendAfterSeconds: number }>("loop_register_start", { identifier, accepted }),
  registerComplete: (challengeId: string, identifier: string, code: string, password: string, displayName: string, marketing: boolean, accepted: boolean) =>
    invoke<{ done?: boolean; window?: boolean; loginError?: string }>("loop_register_complete", { challengeId, identifier, code, password, displayName, marketing, accepted }),
  login: (username: string, password: string, accepted: boolean, remember: boolean) => invoke<{ done?: boolean; window?: boolean }>("loop_login", { username, password, accepted, remember }),
  rememberLoginCredentials: (username: string, password: string, remember: boolean) => invoke("loop_remember_login_credentials", { username, password, remember }),
  loginWindow: (hint?: string) => invoke("loop_login_window", { hint }),
  logout: () => invoke("loop_logout"),
  forgotStart: (identifier: string) => invoke<{ challengeId: string; resendAfterSeconds: number }>("loop_forgot_start", { identifier }),
  forgotReset: (challengeId: string, identifier: string, code: string, newPassword: string) => invoke("loop_forgot_reset", { challengeId, identifier, code, newPassword }),
  credits: () => invoke<Credits>("loop_credits"),
  creditLedger: (limit = 50) => invoke<CreditEntry[]>("loop_credit_ledger", { limit }),
  checkin: () => invoke<any>("loop_checkin"),
  checkinEnabled: () => invoke<boolean>("loop_checkin_enabled"),
  rechargeOptions: () => invoke<{ skus: any; channels: any }>("loop_recharge_options"),
  recharge: (credits: number, channel: string) => invoke<{ order: Order; pay: any; qrSvg: string | null }>("loop_recharge", { credits, channel }),
  rechargeOrder: (id: string) => invoke<Order>("loop_recharge_order", { id }),
  rechargeClose: (id: string) => invoke("loop_recharge_close", { id }),
  rechargeOrders: () => invoke<Order[]>("loop_recharge_orders"),
  accountKey: () => invoke<AccountState>("loop_account_key"),
  restartAgent: () => invoke<boolean>("loop_restart_agent"),
  listDevices: () => invoke<LiveDevice[]>("list_devices"),
};

// ---- 账单与用量 / Loop 账号 ----
export interface Budget { monthlyCny: number; accountDailyCny: number; alertRatio: number }
export interface UsageRow { key: string; label: string; calls: number; tokensIn: number; tokensOut: number; costCny: number; ms: number }
export interface BillingView {
  completed?:Record<string,number>;
  monthStart: number; monthDays: number; month: UsageRow; today: UsageRow; lastMonth: UsageRow; projectedCny: number;
  byCap: UsageRow[]; byAccount: UsageRow[]; byModel: UsageRow[]; daily: { start: number; costCny: number; calls: number }[];
  budget: Budget; anomaly: number | null; cappedAccounts: string[];
  cloudPhones: { id: string; name: string; region: string; code: string; endsAt: number | null; sessions: number | null }[];
}
export interface AccountState {
  loggedIn: boolean; username: string; displayName: string; email: string | null; phone: string | null; appId: string;
  /** The Loop 官方 model key from the account: ok | pending | error | none. */
  key: "ok" | "pending" | "error" | "none"; keyError: string | null; outOfCredits: boolean; clientId: string;
}
/** Credits in micro (1 积分 = 1_000_000). */
export interface Credits { totalMicro: number; giftMicro: number; purchaseMicro: number; expiringSoonMicro: number; updatedAt?: string }
export interface CreditEntry { entryId: string; amountMicro: number; direction: "credit" | "debit" | "writeoff"; kind: string; reason: string; occurredAt: string; appId: string }
export interface Order { id: string; outTradeNo: string; credits: number; amountYuan: number; channel: string; status: "pending" | "paid" | "closed"; expiresAt: string; paidAt: string | null; createdAt: string }
export const credits = (micro: number | null | undefined) => (micro == null ? "—" : (micro / 1_000_000).toLocaleString("zh-CN", { maximumFractionDigits: micro % 1_000_000 === 0 ? 0 : 2 }));

/** Every change of a 交代的事 (each step, question, end). */
/** 对话 text as Loop writes it: `reset` = start over (what came before was a step). */
/** `threadId` and `seq` come from the host (seq counts the deltas of one answer, so a client that fetched `chatInflight` skips what it already has). */
export type ChatDelta = { key: string; delta: string; reset: boolean; thinking?: string; step?: string; threadId?: string; seq?: number };
/** The answer being written in a thread, for a client that opened it mid-answer. */
/** Is the relay set up and connected, how many phones are paired, is this computer kept awake. */
export interface MobileStatus { configured: boolean; online: boolean; devices: number; keepAwake: { on: boolean; error: string | null } }
/** The relay this computer connects to. `fromEnv`: set by LOOP_RELAY_* variables, which win over what is edited here. */
export interface RelayConfig { url: string; token: string; account: string; fromEnv: boolean }
/** A QR code for a phone to scan: `link` is what it holds, `svg` the picture. */
export interface PairOffer { link: string; svg: string; expiresAt: number }
/** A phone that scanned the code and waits for your yes. */
export interface PairPending { from: string; name: string; deviceId: string; since: number }
export interface PairedDevice { filesOnly?:boolean; id: string; name: string; staticPub: string; confirmPub: string; pairedAt: number }
/** Who has taken over a phone: the screen's id and name (「电脑」, 「小林的 iPhone」). */
export interface TakeoverHolder { phoneId: string; client: { id: string; name: string }; since: number }
export type ChatModes = { goal: boolean; fullAccess: boolean };
export interface ChatInflight { key: string; threadId: string; text: string; timeline: ({ t: "think"; text: string } | { t: "step"; label: string })[]; seq: number }

/** 浅 / 中 / 深 */
export type ThinkLevel = "low" | "medium" | "high";
export const THINK_LEVEL: Record<ThinkLevel, string> = { low: "浅", medium: "中", high: "深" };
/** What the model thought, in order, with the lookups it did in between. */
export type ThinkingItem = { t: "think"; text: string } | { t: "step"; label: string };
export interface ThinkingShown { timeline: ThinkingItem[]; ms: number }
/** What the 对话's model can do (agent thinking.ts). */
export interface ThinkingCaps { support: "yes" | "no" | "unknown"; alwaysOn: boolean; levels: boolean; model: string; protocol: string; reason?: string }
// ---- MCP, 审批, 调用记录 ----
export type RiskLevel = "read" | "write" | "exec";
export const RISK: Record<RiskLevel, string> = { read: "只读", write: "写入", exec: "执行" };
/** A server as the page gets it: secrets in `env` / `headers` are masked (••••••). */
export interface McpServerView {
  name: string; description: string; command: string; args: string[]; cwd: string; url: string;
  env: Record<string, string>; headers: Record<string, string>;
  enabled: boolean; chat: boolean; errand: boolean;
  /** The plugin it comes with (it is switched and allowed with the plugin). */
  origin?: string;
  /** When the user said yes to running it (nothing connects before). */
  approvedAt: number | null;
  /** The user's own level per tool. */
  tools: Record<string, RiskLevel>;
  commandFound: boolean; commandPath: string | null;
}
/** What is sent to save one: `approvedAt` is decided by Loop, never by the page. */
export interface McpServerInput {
  description: string; command: string; args: string[]; env: Record<string, string>; cwd: string; url: string; headers: Record<string, string>;
  enabled: boolean; chat: boolean; errand: boolean; approvedAt: number | null; tools: Record<string, RiskLevel>;
}
export interface McpList { servers: McpServerView[]; always: { server: string; tool: string }[]; harness: "loop" | "pi" | "ai-sdk"; path: string }
export interface McpTool { name: string; title: string; description: string; level: RiskLevel; serverLevel: RiskLevel }
export type McpTest = { ok: true; tools: McpTool[] } | { ok: false; error: string };
/** A tool wants to write or run something: the user answers (`closed`: the question is over). */
export interface Approval {
  operation?: string;
  preview?: { label:string; fields:[string,string,unknown][]; streamKey?:string };
  id: string; kind?: string; server: string; tool: string; level: RiskLevel; args: string; threadId?: string; tainted?: boolean; closed?: boolean; questions?: { id: string; header: string; question: string; isOther?: boolean; isSecret?: boolean; options?: { label: string; description: string }[] | null }[] }
export type ApprovalAnswer = "once" | "thread" | "always" | "deny";
export interface AuditRow {
  ts: number; thread: string; scope: "chat" | "errand"; source: string; tool: string; level: RiskLevel | string;
  argsHash: string; argsPreview: string; decision: string; ms: number | null; isError: boolean; resultBytes: number | null; note: string;
}
// ---- 插件, Hook, 从 Claude Code 导入 ----
export type HookEvent = "PreToolUse" | "PostToolUse" | "UserPromptSubmit" | "Stop" | "SessionStart" | "Notification";
export const HOOK_EVENT: Record<HookEvent, { label: string; note: string }> = {
  PreToolUse: { label: "工具运行前", note: "可以拦下这次调用（命令以 2 退出）" },
  PostToolUse: { label: "工具运行后", note: "可以给模型一句反馈（命令以 2 退出）" },
  UserPromptSubmit: { label: "你发消息时", note: "可以拦下这条消息；命令打印的字会交给模型" },
  Stop: { label: "回答完时", note: "拿到最终的回答，比如存一份记录" },
  SessionStart: { label: "新话题开始时", note: "命令打印的字会交给模型" },
  Notification: { label: "Loop 在等你允许时", note: "比如给手机发条通知" },
};
export interface HookDef { id: string; event: HookEvent | string; matcher: string; command: string; timeout: number; enabled: boolean; origin: string; approvedAt: number | null }
export interface HooksList { hooks: HookDef[]; pluginHooks: HookDef[]; events: HookEvent[]; harness: "loop" | "pi" | "ai-sdk" }
export interface PluginView {
  id: string; name: string; version: string; description: string; dir: string;
  skills: { id: string; name: string; description: string }[];
  mcp: { name: string; commandLine: string }[];
  hooks: HookDef[]; skippedHooks: number;
  enabled: boolean; chat: boolean; errand: boolean; approvedAt: number | null;
  /** It has programs to run (MCP servers, hooks): they wait for the user's yes. */
  needsApproval: boolean;
}
export interface ScanItem { id: string; name: string; detail: string; exists: boolean }
export interface ClaudeScan { found: boolean; skills: ScanItem[]; mcp: ScanItem[]; hooks: ScanItem[]; plugins: ScanItem[] }
export type ImportKind = "skill" | "mcp" | "hook" | "plugin";

export function onApproval(fn: (a: Approval) => void): () => void {
  const un = listen<Approval>("loop://approval", (ev) => fn(ev.payload));
  un.catch(() => {});
  return () => { un.then((u) => u()).catch(() => {}); };
}

export function onChatDelta(fn: (d: ChatDelta) => void): () => void {
  const un = listen<ChatDelta>("loop://chat-delta", (ev) => fn(ev.payload));
  // Outside the app (a plain browser) there are no events: answers still come whole.
  un.catch(() => {});
  return () => { un.then((u) => u()).catch(() => {}); };
}

export function onChatQueued(fn: (e: { key: string; threadId: string }) => void) {
  const un = listen<{ key: string; threadId: string }>("loop://chat-queued", (ev) => fn(ev.payload));
  un.catch(() => {});
  return () => { un.then((u) => u()).catch(() => {}); };
}

export function onChatStart(fn: (e: { key: string; threadId: string }) => void): () => void {
  const un = listen<{ key: string; threadId: string }>("loop://chat-start", (ev) => fn(ev.payload));
  un.catch(() => {});
  return () => { un.then((u) => u()).catch(() => {}); };
}

/** The answer is stored (or the turn failed): read the thread again. */
export function onChatDone(fn: (e: { key: string; threadId: string }) => void): () => void {
  const un = listen<{ key: string; threadId: string }>("loop://chat-done", (ev) => fn(ev.payload));
  un.catch(() => {});
  return () => { un.then((u) => u()).catch(() => {}); };
}

export function onErrand(fn: (e: PhoneTask) => void): () => void {
  const un = listen<PhoneTask>("loop://errand", (ev) => fn(ev.payload));
  return () => { un.then((u) => u()); };
}

export function onComputerTask(fn: (e: ComputerTask) => void): () => void {
  const un = listen<ComputerTask>("loop://computer-task", (ev) => fn(ev.payload));
  return () => { un.then((u) => u()).catch(() => {}); };
}
// Keep the detail query on the dashboard's clock even when it is opened later.
export const recentRunsSince = (snapshot: TodayView | null) => (snapshot?.updatedAt ?? Date.now()) - 86400000;
const readRuns = snapshotReader((since: number) => loop.phoneRuns(null, since));
export const snapshots = {
  assigned: snapshotReader(() => loop.assigned(null, null)),
  posts: snapshotReader(loop.posts),
  calendar: snapshotReader(loop.calendar),
  runs: (snapshot: TodayView | null, full: boolean) => readRuns(snapshot, full ? 0 : recentRunsSince(snapshot)),
};

/** Re-run `fn` whenever the engine reports a change (and every `ms` as a fallback). */
export function onChanged(fn: () => void, ms = 15000): () => void {
  const t = setInterval(fn, ms);
  const un = listen("loop://changed", () => fn());
  return () => {
    clearInterval(t);
    un.then((u) => u());
  };
}

// ---- formatting (UI_SPEC §8) ----
export const hhmm = (t: number | null | undefined) => {
  if (!t) return "—";
  const d = new Date(t);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];
export const dateLabel = (t: number | null | undefined) => {
  if (!t) return "时间待定";
  const d = new Date(t);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 周${WEEKDAYS[d.getDay()]}`;
};
export const dateTimeLabel = (t: number | null | undefined) => {
  if (!t) return "时间待定";
  const d = new Date(t);
  return `${dateLabel(t)} ${hhmm(d.getTime())}`;
};
export const fans = (n: number | null | undefined) => (n == null ? "—" : n >= 10000 ? `${(n / 10000).toFixed(2).replace(/\.?0+$/, "")} 万` : n.toLocaleString("en-US"));
export const signed = (n: number | null | undefined) => (n == null ? "—" : n === 0 ? "0" : n > 0 ? `+${n.toLocaleString("en-US")}` : `−${Math.abs(n).toLocaleString("en-US")}`);
/** The names of the skills the user saved (deleted ones too: their runs keep the name). */
const savedNames = new Map<string, string>();
export function setSkillNames(list: { id: string; title: string }[]): boolean {
  const before = JSON.stringify([...savedNames]);
  savedNames.clear();
  for (const k of list) savedNames.set(k.id, k.title);
  return JSON.stringify([...savedNames]) !== before;
}
export const skillTitle = (id: string) => smaSpecTitles.get(id) ?? (id.startsWith("sma.") ? `SMA · ${id.slice(4)}` : id.startsWith("mine.")
    ? savedNames.get(id) ?? "我存的流程"
    : ({ reply_comments: "回评论", publish: "发布", read_stats: "读数据", warmup: "养号", morning_check: "晨检", profile_sync: "同步账号资料" } as Record<string, string>)[id.split(".").pop() ?? ""] ?? id);
/** Human words for a job schedule (`every 2h jitter 15m`, `at 07:30,19:30`, `manual`). */
export const schedText = (s: string) => {
  const m = s.replace(/ jitter .*/, "");
  if (m === "manual" || !m) return "交代时才做";
  if (m.startsWith("every ")) return `每 ${m.slice(6).replace("h", " 小时").replace("m", " 分钟")}`;
  if (m.startsWith("at ")) return `每天 ${m.slice(3).split(",").join("、")}`;
  return s;
};
export const TRUST: Record<string, string> = { confirm: "每条先给我看", sample: "抽查 20%", auto: "放心交给它" };
export const STATUS: Record<string, string> = { hot: "互动增长", bad: "异常", paused: "已暂停", need: "等你", ok: "正常", new: "" };
export const ago = (t: number) => {
  const m = Math.max(0, Math.round((Date.now() - t) / 60000));
  if (m < 1) return "刚刚";
  if (m < 60) return `${m} 分钟前`;
  if (m < 1440) return `${Math.round(m / 60)} 小时前`;
  if (m < 10080) return `${Math.round(m / 1440)} 天前`;
  const d = new Date(t);
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
};
