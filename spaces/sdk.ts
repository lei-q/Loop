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
  capabilities: ("accounts" | "publish" | "devices" | "analytics" | "calendar" | "comments" | "skills" | "tasks" | "navigation")[];
}

export interface SpaceAccount {
  id: string;
  handle: string;
  platform: string;
  platformName: string;
  phone: string;
  blocked: string;
  phoneId: string;
  personaName: string;
  followers: number | null;
  delta: number | null;
  status: string;
  statusNote: string;
  replyTrust: string | null;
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

export interface SpaceProps {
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
  navigation?: { account(id: string, tab?: string): void; previewPhone(id: string): void };
  accounts?: readonly SpaceAccount[];
  addAccount?: () => void;
  publish?: {
    pickMedia(): Promise<string[]>;
    /** 只读。逐账号展示结果；存在 blocked 时不能提交，review 需人工核对。 */
    check(post: Post): Promise<PostCheck>;
    submit(post: Post, fingerprint: string): Promise<PostReceipt[]>;
    status(receipt: PostReceipt): Promise<{ state: "running" | "asking" | "need_you" | "paused" | "done" | "failed" | "stopped"; detail: string }>;
    openThread(threadId: string): void;
  };
}
