import { createContext, useContext, useLayoutEffect, useState, type ReactNode } from "react";

// Transient UI preferences belong to one visit. Never store approvals or submissions here.
export const ViewState = createContext<Map<string, unknown> | null>(null);
export function useViewState<T>(key: string, initial: T) {
  const memory = useContext(ViewState);
  const pair = useState<T>(() => memory?.has(key) ? memory.get(key) as T : initial);
  const [value] = pair;
  useLayoutEffect(() => { memory?.set(key, value); }, [memory, key, value]);
  return pair;
}

// 空间协议 v1。只包含类型，外部团队可在独立工程提供模拟宿主。
export interface SpaceManifest {
  protocol: 1;
  id: string;
  version: string;
  name: string;
  short: string;
  color: string;
  desc: string;
  features: string[];
  order?: number;
  iconPath?: string;
  skillPrefixes?: string[];
  capabilities: ("accounts" | "publish" | "devices" | "analytics" | "calendar" | "comments" | "skills" | "tasks" | "navigation" | "insights" | "monitor" | "adapt" | "conversation" | "creative" | "recording" | "aigc" | "meeting")[];
}

export type BrowserResult = {
  distribution?: Distribution;
  task:string; binding:string; platform:string; handle:string; title:string; submittedAt:number;
  link:string|null; candidate:string|null; linkChecked:number|null;
};
export type BrowserSample = { automatic:boolean; at:number; scope:string; metrics:Record<string,string> };
export type BrowserJob = { task:string; post:Post; attempted:boolean; platform:string; handle:string };
export interface SpaceAccount {
  publishRoute?: { channel:"phone"|"browser"|null; reason:string; binding:string|null };
  browser?: { standalone?:boolean; id:string; global:boolean; identity:string; samples:BrowserSample[] };
  country?: string | null;
  publishZone?: string;
  id: string;
  handle: string;
  platform: string;
  platformName: string;
  platformIcon?: string;
  avatar?: string;
  phone: string;
  region: "cn" | "gl";
  blocked: string;
  phoneId: string;
  /** Stable person/group identity. Missing values must not be guessed by spaces. */
  personaId: string;
  personaName: string;
  /** Explicit content or market series used for cross-region comparison. */
  topic: string;
  goal?:string;
  followersAt?:number|null;
  comparedAt?:number|null;
  /** Last known follower count per day, oldest first. Null before the first sample. */
  trend?: readonly (number | null)[];
  followers: number | null;
  delta: number | null;
  status: string;
  statusNote: string;
  replyTrust: string | null;
}

export type PublishTime = { plannedAt: number; publishZone: string; error?: never }
  | { error: string; plannedAt?: never; publishZone?: never };

export interface ScheduledCopy {
  post: Post;
  fingerprint: string;
  plannedAt: number;
  publishZone: string;
}
export interface ScheduledPost {
  distribution?: Distribution;
  browser?:boolean;
  publishZone?: string | null;
  id: string;
  accountId: string;
  title: string;
  plannedAt: number;
  error: string | null;
}
export interface Post {
  distribution?: Distribution;
  browserBinding?:string;
  accountIds: string[];
  title: string;
  body: string;
  files: string[];
}

export interface PostCheck {
  fingerprint: string;
  rows: {
    accountId: string;
    handle: string;
    platform: string;
    blocked: string[];
    review: string[];
  }[];
}

export interface PostReceipt {
  accountId: string;
  threadId: string;
  taskId: string;
}

export type PublishRecord = PostReceipt & {
  distribution?:Distribution; platform?:string; label:string; submittedAt:number;
  fingerprint:string; verification?:string; submitted?:boolean; failure?:string;
};
export interface Distribution { id: string; title: string }
export interface DistributionCopy {
  original: Distribution;
  taskId: string;
  platform: string;
  handle: string;
  title: string;
  submittedAt: number;
  pendingVerification: boolean;
  metrics?: { at: number; likes: number; comments: number; saves: number };
}

export interface SkillParam { name: string; title: string; example: string | null; default: string | null; required: boolean; type: "text" | "list" | "bool" | "number" }
export interface SkillCard { id: string; title: string; app: string; version: number; about: string; schedule: string; trust: string; commits: string[]; accounts: string[]; runs30d: number; ok30d: number; params: SkillParam[]; can?: string[]; cannot?: string[] }
export interface LiveComment { draftId: string; user: string; text: string; reply: string; status: string; at: number }
export interface LiveView { accountId: string; handle: string; phoneId: string; note: string; title: string | null; publishedAt: number | null; series: [number, number][]; median: number | null; comments: LiveComment[] }
export interface PostRow { accountId: string; handle: string; title: string; likes: number | null; comments: number | null; saves: number | null; saveRatio: number | null; vsUsual: number | null; delta: number | null; readAt: number; brief: string | null; publishedAt: number | null }
export interface CalItem { targetKind?:"job"|"run"|"content";targetId?:string; accountId: string; at: number; kind: string; title: string; status: string; phoneId: string }

export interface SpaceDevice {
  id: string;
  name: string;
  region: "cn" | "gl";
  running: string | null;
  next: string | null;
}

export interface MonitorPlan {
  accountId: string;
  revision: number;
  skillId?: string;
  phoneId: string;
  handle: string;
  goal: string;
  focus: string;
  enabled: boolean;
  collect: boolean;
  hours: number;
  nextAt: number;
  lastRun: string;
  reason: string;
  baseline: number | null;
  strategy: string;
  failures: number;
  startedAt: number;
  target?: number | null;
  awaitingData?: boolean;
}

export interface MonitorSettings {
  accountId: string;
  revision: number;
  goal: string;
  focus: string;
  hours: number;
  collect: boolean;
  enabled: boolean;
  target?: number | null;
}

export interface ReplyDirection {kind?:"ideas"|"profile"; sessionId?: string; stage: string; goal: string; personal: boolean}
export type ReplyIdea = {label:string; text:string; why:string};
export type ChatInsight = {kind:"进展"|"信息"|"倾向"|"预测"|"建议"; text:string; evidence:number[]};
export interface ModelDraft {ideas?:ReplyIdea[]; profile?:ChatInsight[]; text:string; model:string; cacheHit:boolean; cachedTokens:number; style?:string|null}

export interface ConversationScreen {
  phoneId: string;
  package: string;
  title: string;
  lines: { text: string; side: "me" | "other" | "unknown" }[];
  focused: boolean;
  empty: boolean;
}

export interface IdeaBlock {
  video?: string;
  kind: string;
  text: string;
  image?: number;
  styles?: { offset: number; length: number; style: string; href?: string }[];
}

export interface IdeaArticle {
  kind: string;
  title: string;
  author: string;
  blocks: IdeaBlock[];
  truncated: boolean;
}

export interface IdeaReading {
  upgradeLinks?: boolean;
  videoHint?: boolean;
  content: IdeaArticle;
  quote: IdeaArticle | null;
  total: number;
}

export interface Idea {
  info?: { title: string; skill: boolean; repository: string | null } | null;
  id: number;
  createdAt: number;
  links: string[];
  note: string;
  feishu: boolean;
  favorite: boolean;
  cover: string | null;
  customCover?: boolean;
  pendingCover?: boolean;
}

export type CanvasKind = "image" | "video" | "audio";
export interface CanvasModel {
  id: string;
  kind: CanvasKind;
  rates: Record<string, number>;
  unit: number | null;
}
export interface CanvasRequest {
  kind: CanvasKind;
  prompt: string;
  model: string;
  ratio: string;
  seconds: number;
  resolution: string;
  voice: string;
}

export interface SpaceProps {
  meeting?: {
    call<T>(op: string, mid?: string, body?: Record<string,unknown>): Promise<T>;
    media(path: string): string;
  };
  aigc?: {
    demo: boolean;
    assets: { name: string; from: string; read(): Promise<File> }[];
    covers(): Promise<{ name: string; src: string }[]>;
    drops(receive: (files: Promise<File>[], x: number, y: number) => void): () => void;
    models(): Promise<CanvasModel[]>;
    generate(request: CanvasRequest, images: string[]): Promise<Blob | string>;
    video(id: string): Promise<Blob | null>;
  };
  recording?: {
    phones: {id: string; name: string}[];
    addPhone(): void;
    open(id: string, source: "front" | "back" | "screen" | "mic", signal: AbortSignal, onOrientation?: (degrees: number) => void): Promise<MediaStream>;
    save(file: Blob, name: string): Promise<string | null>;
    regionOverlay?(): Promise<{
      set(rect: { x: number; y: number; w: number; h: number }): Promise<void>;
      close(): Promise<void>;
    }>;
    protect?(): Promise<() => Promise<void>>;
    float?(): Promise<() => Promise<void>>;
  };
  creative?: {
    received?: { count:number; open():void };
    readerId?: number;
    readerBar?(brand: ReactNode, modes?: ReactNode, actions?: ReactNode): ReactNode;
    video?<T>(request: {action: string; [key:string]: unknown}): Promise<T>;
    fitReader?(width:number, height:number):void;
    openReader?(id: number): Promise<boolean>;
    closeReader?(): void;
    fullscreen?(): void;
    cite?(evidence: string, images: string[]): Promise<void>;
    read?(id: number, index: number, refresh?: boolean): Promise<IdeaReading>;
    photo?(id: number, index: number, slot: number): Promise<string>;
    translate?(id: number, parts: string[]): Promise<string[]>;
    platformIcon?(id: string): string | undefined;
    items(action: "list" | "add" | "remove" | "note" | "favorite" | "cover" | "retry", id?: number, value?: string): Promise<Idea[]>;
    settings(): void;
    open(url: string, failed?: () => void): void;
    discuss(items: Idea[]): void;
    related?(item: Idea): {title:string;open:()=>void}[];
  };
  badge?(count: number): void;
  conversation?: {
    preview: boolean;
    addPhone(): void;
    mirror(phoneId: string): import("react").ReactNode;
    defaultAvatarStyle?(id: string): import("react").CSSProperties;
    read(phoneId: string): Promise<ConversationScreen | null>;
    open(screen: ConversationScreen): Promise<ConversationScreen | null>;
    held(phoneId:string): boolean;
    release(phoneId:string): Promise<void>;
    host(screen:ConversationScreen, limit:number): Promise<string>;
    stopHosting(session:string): Promise<void>;
    write(expected: ConversationScreen, text: string, send: boolean, replace?: string, session?:string): Promise<"placed" | "tapped" | `conflict:${string}`>;
    appName(pkg: string): string;
  };
  /** Drafts are scoped to this chat. Auto-send requires an explicitly started session. */
  assistant?: {
    draftReply(screen: ConversationScreen, previous: string|undefined, managed:boolean, direction:ReplyDirection): Promise<ModelDraft>;
  };
  manifest: Readonly<SpaceManifest>;
  tab?: string;
  revision: number;
  refresh(): void;
  toast(message: string, error?: boolean): void;
  devices?: readonly SpaceDevice[];
  analytics?: { live(): Promise<LiveView[]>; posts(): Promise<PostRow[]>; distributions?(): Promise<DistributionCopy[]> };
  calendar?: (from: number) => Promise<CalItem[]>;
  comments?: {
    send(id:string, text?:string, source?:LiveComment):Promise<unknown>;
    drop(id:string, source?:LiveComment):Promise<unknown>;
  };
  skills?: {
    list(): Promise<SkillCard[]>;
    run(skillId: string, phoneId: string, accountId: string, params: Record<string, string>): Promise<string>;
  };
  tasks?: { routines?: import("react").ReactNode; create(skill?: string, kind?: "rep" | "pub"): void };
  navigation?: { distribution?(id:string):void; calendarItem(item:CalItem):void; account(id: string, tab?: string, title?:string): void; previewPhone(id: string): void };
  accounts?: readonly SpaceAccount[];
  browserAccounts?: readonly SpaceAccount[];
  addAccount?: () => void;
  insights?: {
    work?: ReactNode;
    submit(accountId:string,key:string,kind:"idea"|"alert"|"strategy",title:string,evidence:string):Promise<void|{id:string;state:string}>;
    today(rowId?:string):void;
    verification?:{taskId?:string|null;card:import("react").ReactNode}[];
    scheduleId?:string;
    discuss(accountId:string | string[],title:string,evidence:string):void;
  };
  monitor?: {
    trace?(runId:string):void;
    reviews: readonly {runId?:string;accountId:string;at:number;strategy:string;action:string;readAt?:number|null;fresh?:boolean;value?:number|null;delta?:number|null}[];
    plans: readonly MonitorPlan[];
    configure(settings: MonitorSettings): Promise<MonitorPlan>;
  };
  adapt?: {
    rewrite?(input:{platform:string;title:string;body:string;tags:string}):Promise<{title:string;body:string;reason:string}>;
    sourceAccountId?:string;
    sourceRevision?:number;
    workId?:string;
    chatDraft?: {threadId?:string;contentId?:string;origin?:string;tags?:string;id:string;accountId:string;title:string;body:string;files:string[]};
    approved: readonly {id:string;accountId:string;title:string;revision:number}[];
    load(id:string):Promise<{title:string;body:string;tags:string;files:string[];revision:number}>;
  };
  publish?: {
    browserJobs?:readonly BrowserJob[];
    browserResults?:readonly BrowserResult[];
    recoverLink?(task:string,url?:string):Promise<void>;
    browserAction?(task:string, action:"prepare"|"fill"|"done"|"cancel"):Promise<string|void>;
    receipts?:readonly PublishRecord[];
    history?():Promise<PublishRecord[]>;
    pickMedia(): Promise<string[]>;
    preview?(path:string):Promise<string>;
    planTime(value: string, zone?: string): PublishTime;
    publishLabel(at: number, zone?: string | null): string;
    schedule(copies: ScheduledCopy[], origin?:string):Promise<void>;
    scheduled: readonly ScheduledPost[];
    cancelSchedule(id:string):Promise<void>;
    /** 只读。逐账号展示结果；存在 blocked 时不能提交，review 需人工核对。 */
    check(post: Post): Promise<PostCheck>;
    submit(post: Post, fingerprint: string, origin?:string): Promise<PostReceipt[]>;
    /** Group the receipts from a single confirmation for one completion notice. */
    trackBatch?(taskIds: string[]): void;
    status(receipt: PostReceipt): Promise<{ state: "running" | "asking" | "need_you" | "paused" | "done" | "failed" | "stopped"; detail: string }>;
    viewPhone?(accountId:string,onReturn:()=>void):void;
    openThread(threadId: string): void;
  };
}
