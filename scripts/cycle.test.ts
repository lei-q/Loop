import { expect, test, afterEach } from "bun:test";
import { adaptDraft, adaptNote } from "../spaces/broadcast/adapt";
import { canAuthorizeBatch } from "../spaces/broadcast/guards";
import { cycle, discussion, type Work } from "../src/loop/cycle";
import { getTransport, setTransport } from "../src/loop/transport";

const original = getTransport();
afterEach(() => setTransport(original));
const work = {
  id: "w",
  revision: 8,
  accountId: "a",
  handle: "@小鹿",
  topic: "一周早餐",
  evidence: "读者询问酱汁",
  files: ["图片.jpg"],
  state: "waiting",
  history: [{ at: 1, note: "配合创作" }],
  brief: "注意花生过敏",
} as Work;

test("discussion contains the account, evidence, prior brief and materials", () => {
  const d = discussion(work);
  expect(d.key).toBe("cycle:w");
  expect(d.accountId).toBe("a");
  for (const text of ["一周早餐", "读者询问酱汁", "图片.jpg", "注意花生过敏", "配合创作"])
    expect(d.evidence).toContain(text);
});
test("generation and approval never issue a publish command", async () => {
  const calls: string[] = [];
  setTransport({
    ...original,
    call: async <T>(cmd: string, args?: Record<string, unknown>) => {
      calls.push(cmd);
      if (cmd === "loop_cycle_act")
        expect(args?.change).toMatchObject({ id: "w", revision: 8, action: "approve" });
      return work as T;
    },
  });
  await cycle.generate(work);
  await cycle.act(work, "approve", { title: "拟稿", body: "文本" });
  expect(calls).toEqual(["loop_cycle_generate", "loop_cycle_act"]);
  await cycle.schedule(work, 1234);
  expect(calls[2]).toBe("loop_cycle_schedule");
});
test("upload uses ordered host-bound chunks and never sends a client file path", async () => {
  let index = 0;
  const file = new File([new Uint8Array(200000)], "选题封面.jpg");
  setTransport({
    ...original,
    call: async <T>(cmd: string, args?: Record<string, unknown>) => {
      expect(cmd).toBe("loop_cycle_upload");
      const part = args?.part as Record<string, unknown>;
      expect(part).toMatchObject({ revision: 8, id: "w", offset: index, size: 200000, name: file.name });
      expect(part).not.toHaveProperty("path");
      expect(part.token).toBe(index ? "from-host" : undefined);
      index += atob(part.data as string).length;
      return (index < file.size ? { token: "from-host" } : { work }) as T;
    },
  });
  expect(await cycle.upload(work, file)).toMatchObject({ revision: 8 });
  expect(index).toBe(file.size);
  await expect(cycle.upload(work, new File([], "empty.png"))).rejects.toThrow();
});
test("platform copies preserve original text, tags and isolated media", () => {
  const d = { title: "标题", body: "原稿", files: ["素材.png"], tags: "早餐 #早餐,教程" };
  const xhs = adaptDraft(d, "xhs"),
    dy = adaptDraft(d, "douyin");
  expect(xhs.title).toBe(d.title);
  expect(xhs.tags).toBe("#早餐 #教程");
  expect(dy.title).toBe("");
  expect(dy.body).toBe("标题\n\n原稿");
  dy.files.pop();
  expect(xhs.files).toEqual(d.files);
  expect(d.tags).toBe("早餐 #早餐,教程");
  const long = adaptDraft({ ...d, body: "文".repeat(350) }, "x");
  expect(long.body.length).toBeGreaterThan(350);
  expect(adaptNote(long, "x")).toContain("手动精简");
});
test("every selected destination needs its own valid report and review", () => {
  const entry = (id: string, blocked: string[] = []) => ({
    accountId: id,
    report: { fingerprint: id, rows: [{ accountId: id, handle: id, platform: "xhs", blocked, review: ["身份"] }] },
  });
  expect(canAuthorizeBatch([entry("one"), entry("two")], { one: true })).toBe(false);
  expect(canAuthorizeBatch([entry("one"), entry("two", ["未登录"])], { one: true, two: true })).toBe(false);
  expect(canAuthorizeBatch([entry("one"), entry("two")], { one: true, two: true })).toBe(true);
});
