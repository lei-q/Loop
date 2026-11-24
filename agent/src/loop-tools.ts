/**
 * The 对话 model's own tools: look up accounts, phones, a persona, memories, the skills Loop
 * can be handed; change a persona (人设 / 人物背景 / 底线 / 目标) and memories. Everything runs
 * in Loop (Rust, `loop_core::assistant`), called back over the stdio pipe (see host.ts).
 *
 * A turn collects what it did: `steps` (short labels, shown under the answer) and `changes`
 * (what was written, each undoable from the chat).
 */
import { tool } from "ai";
import { z } from "zod";
import { callHost } from "./host";

export interface Change {
  kind: string;
  accountId: string;
  handle: string;
  label: string;
  before: unknown;
  after: unknown;
  memoryId?: string;
  undone?: boolean;
}

export interface Turn {
  steps: string[];
  changes: Change[];
}

type Host = (name: string, args: unknown) => Promise<any>;
const viaLoop: Host = (name, args) => callHost("tool", { name, args });

const who = z.string().describe("账号：handle（带不带 @ 都行）、id，或用户说的名字");

/**
 * Tools for one chat turn; `turn` fills up as the model uses them. `name` turns what the model
 * passed (often an id) into what the user knows (the handle) for the step labels.
 */
export function loopTools(turn: Turn, host: Host = viaLoop, name: (who: string) => string = (w) => w) {
  const step = (label: string) => {
    if (!turn.steps.includes(label)) turn.steps.push(label);
  };
  // Errors go back to the model as text so it can fix the call (wrong name, empty field…).
  const run = async (name: string, args: unknown, label: string) => {
    step(label);
    try {
      const r = await host(name, args);
      if (r?.change) turn.changes.push(r.change as Change);
      return r;
    } catch (e) {
      return { error: (e as Error).message };
    }
  };
  return {
    list_accounts: tool({
      description: "列出所有账号：平台、在哪部手机、人设名、状态、粉丝、在做的事。",
      inputSchema: z.object({}),
      execute: () => run("accounts", {}, "查看所有账号"),
    }),
    list_phones: tool({
      description: "列出所有手机：国内/海外、USB/无线/云机、上面的账号、正在做什么、休息时间，以及最近一次测到的状态 state（型号、安卓版本、电量、是否充电、存储剩余/总共、网络、多久前测的；连不上时是最后在线时间）。",
      inputSchema: z.object({}),
      execute: () => run("phones", {}, "查看所有手机"),
    }),
    get_account: tool({
      description:
        "查看一个账号的全部资料：平台、人设（名字、一句话性格 voice、底线 rules、人物背景 bio、哪些号共用这个人设）、目标、记忆（规矩/观众/规律/教训，带 id）、登录情况（loginCheckedAt 最近一次晨检确认登录正常的时间，loginProblem 等用户处理的登录问题）、Loop 替它发过几篇、最近一次由 Loop 发布的时间和标题、加进 Loop 的时间（不是账号注册时间）、在做的事和节奏、接下来要做的、最近运行、最近笔记的数据。回答关于某个账号的问题前先调用它。",
      inputSchema: z.object({ account: who }),
      execute: ({ account }) => run("account", { account }, `查看 ${name(account)} 的人设、记忆和数据`),
    }),
    get_phone: tool({
      description: "查看一部手机：型号和系统、电量（含过去一天的变化）、存储、网络、装了哪些 App、是否连得上（最后在线时间）、上面的账号、正在做和接下来要做的事、最近运行、暂停的账号。可以用手机名或它上面的账号来指。用户问手机的任何情况都先调用它。",
      inputSchema: z.object({ phone: z.string().describe("手机名、id，或它上面的账号") }),
      execute: ({ phone }) => run("phone", { phone }, `查看手机 ${name(phone)}`),
    }),
    search_memory: tool({
      description: "在记忆里按关键词找（可只找一个账号的）。",
      inputSchema: z.object({ query: z.string(), account: who.optional() }),
      execute: ({ query, account }) => run("search_memory", { query, account }, `在记忆里找「${query}」`),
    }),
    list_skills: tool({
      description: "Loop 能交代给账号去做的事（技能 id 和名字），给 assign 动作挑 skillId 用。",
      inputSchema: z.object({}),
      execute: () => run("skills", {}, "查看能交代的事"),
    }),
    about_loop: tool({
      description: "关于你自己（Loop）：你是什么、版本、每项能力现在用的哪个模型、连了几部手机几个账号、现在能做和还做不到的事。用户问「你是谁」「你能做什么」「你用的什么模型」「你能不能……」时先调用它，照实回答，不要猜。",
      inputSchema: z.object({}),
      execute: () => run("about_loop", {}, "看看自己的情况"),
    }),
    update_persona: tool({
      description:
        "修改一个账号的人设并立即保存（用户能在对话里一键撤销）。只传要改的字段：name 名字、voice 一句话性格、rules 底线（整组替换）、add_rules 追加底线、bio 人物背景（整段替换）、append_bio 在人物背景后面追加一段、goal 目标。改之前先用 get_account 看现在的内容，补充用 append_bio / add_rules，别把原有内容冲掉。",
      inputSchema: z.object({
        account: who,
        name: z.string().optional(),
        voice: z.string().optional(),
        rules: z.array(z.string()).optional(),
        add_rules: z.array(z.string()).optional(),
        bio: z.string().optional(),
        append_bio: z.string().optional(),
        goal: z.string().optional(),
      }),
      execute: (args) => run("update_persona", args, `修改 ${name(args.account)} 的人设`),
    }),
    add_memory: tool({
      description: "给一个账号记下一条记忆（回评论、写文案时会用到）。kind：rule 规矩（要做/不要做的）、audience 观众（粉丝是谁、喜欢什么）、pattern 规律、lesson 教训。",
      inputSchema: z.object({ account: who, kind: z.enum(["rule", "audience", "pattern", "lesson"]), text: z.string().describe("一句话，具体") }),
      execute: (args) => run("add_memory", args, `给 ${name(args.account)} 记下一条记忆`),
    }),
    delete_memory: tool({
      description: "删掉一条记忆（memory_id 从 get_account 的 memories 里拿）。",
      inputSchema: z.object({ memory_id: z.string() }),
      execute: (args) => run("delete_memory", args, "删掉一条记忆"),
    }),
  };
}

/** A short label for a web tool call (they come from skills/ai, see web.ts). */
export function webStep(name: string, input: any): string | null {
  if (name === "web_search") return `搜索「${String(input?.query ?? "").slice(0, 30)}」`;
  if (name === "fetch_page") {
    try {
      return `打开 ${new URL(String(input?.url)).hostname}`;
    } catch {
      return "打开网页";
    }
  }
  return null;
}
