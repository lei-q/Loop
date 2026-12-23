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
  capabilities: ("accounts" | "publish" | "devices" | "analytics" | "calendar" | "comments" | "skills" | "tasks" | "navigation" | "insights" | "monitor" | "adapt" | "conversation")[];
}

export interface SpaceAccount {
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
  followers: number | null;
  delta: number | null;
  status: string;
  statusNote: string;
  replyTrust: string | null;
}

export interface ScheduledPost {
  id: string;
  accountId: string;
  title: string;
  plannedAt: number;
  error: string | null;
}
export interface Post {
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

export interface SkillParam { name: string; title: string; example: string | null; default: string | null; required: boolean; type: "text" | "list" | "bool" | "number" }
export interface SkillCard { id: string; title: string; app: string; version: number; about: string; schedule: string; trust: string; commits: string[]; accounts: string[]; runs30d: number; ok30d: number; params: SkillParam[]; can?: string[]; cannot?: string[] }
export interface LiveComment { draftId: string; user: string; text: string; reply: string; status: string; at: number }
export interface LiveView { accountId: string; handle: string; phoneId: string; note: string; title: string | null; publishedAt: number | null; series: [number, number][]; median: number | null; comments: LiveComment[] }
export interface PostRow { accountId: string; handle: string; title: string; likes: number | null; comments: number | null; saves: number | null; saveRatio: number | null; vsUsual: number | null; delta: number | null; readAt: number; brief: string | null; publishedAt: number | null }
export interface CalItem { accountId: string; at: number; kind: string; title: string; status: string; phoneId: string }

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

export interface ConversationScreen {
  phoneId: string;
  package: string;
  title: string;
  lines: { text: string; side: "me" | "other" | "unknown" }[];
  focused: boolean;
  empty: boolean;
}

export interface SpaceProps {
  badge?(count: number): void;
  conversation?: {
    preview: boolean;
    addPhone(): void;
    mirror(phoneId: string): import("react").ReactNode;
    defaultAvatarStyle?(id: string): import("react").CSSProperties;
    read(phoneId: string): Promise<ConversationScreen | null>;
    open(screen: ConversationScreen): Promise<void>;
    write(expected: ConversationScreen, text: string, send: boolean): Promise<"placed" | "tapped">;
    appName(pkg: string): string;
  };
  /** Use Loop's configured model for context-aware drafts. The space must still ask before sending. */
  assistant?: {
    draftReply(screen: ConversationScreen, previous?: string): Promise<string>;
  };
  manifest: Readonly<SpaceManifest>;
  tab?: string;
  revision: number;
  refresh(): void;
  toast(message: string, error?: boolean): void;
  devices?: readonly SpaceDevice[];
  analytics?: { live(): Promise<LiveView[]>; posts(): Promise<PostRow[]> };
  calendar?: (from: number) => Promise<CalItem[]>;
  comments?: { send(id: string, text?: string): Promise<unknown>; drop(id: string): Promise<unknown> };
  skills?: {
    list(): Promise<SkillCard[]>;
    run(skillId: string, phoneId: string, accountId: string, params: Record<string, string>): Promise<string>;
  };
  tasks?: { create(skill?: string, kind?: "rep" | "pub"): void };
  navigation?: { account(id: string, tab?: string, title?:string): void; previewPhone(id: string): void };
  accounts?: readonly SpaceAccount[];
  addAccount?: () => void;
  insights?: {
    submit(accountId:string,key:string,kind:"idea"|"alert"|"strategy",title:string,evidence:string):Promise<void>;
    today():void;
    discuss(accountId:string,title:string,evidence:string):void;
  };
  monitor?: {
    trace?(runId:string):void;
    reviews: readonly {runId?:string;accountId:string;at:number;strategy:string;action:string;readAt?:number|null;fresh?:boolean;value?:number|null;delta?:number|null}[];
    plans: readonly MonitorPlan[];
    configure(settings: MonitorSettings): Promise<MonitorPlan>;
  };
  adapt?: {
    chatDraft?: {origin?:string;tags?:string;id:string;accountId:string;title:string;body:string;files:string[]};
    approved: readonly {id:string;accountId:string;title:string;revision:number}[];
    load(id:string):Promise<{title:string;body:string;tags:string;files:string[];revision:number}>;
  };
  publish?: {
    receipts?:readonly (PostReceipt&{label:string;submittedAt:number;fingerprint:string})[];
    pickMedia(): Promise<string[]>;
    preview?(path:string):Promise<string>;
    /** 只读。逐账号展示结果；存在 blocked 时不能提交，review 需人工核对。 */
    schedule(copies: {post:Post;fingerprint:string}[], at:number, origin?:string):Promise<void>;
    scheduled: readonly ScheduledPost[];
    cancelSchedule(id:string):Promise<void>;
    check(post: Post): Promise<PostCheck>;
    submit(post: Post, fingerprint: string, origin?:string): Promise<PostReceipt[]>;
    status(receipt: PostReceipt): Promise<{ state: "running" | "asking" | "need_you" | "paused" | "done" | "failed" | "stopped"; detail: string }>;
    openThread(threadId: string): void;
  };
}
