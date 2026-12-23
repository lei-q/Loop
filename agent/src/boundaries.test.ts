import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { boundaries } from "./boundaries";
import { PROMISE_NOTES, guardPromises } from "../planner/chat";
import { guard as captionGuard } from "../publishing/caption";
import { COMMIT_WORDS } from "../phone/errand";
import { CONTACT_WORDS, REPLY_MAX, guard } from "../operations/reply";

const reply = (text: string) => ({ action: "reply" as const, sensitive: null, text, reason: "" });

describe("边界页读的是真正在拦的东西", () => {
  test("the buttons that cannot be taken back are the same list on the gateway side (Rust) and the model side", () => {
    const rs = readFileSync(join(import.meta.dir, "../../crates/loop-core/src/phone_task/mod.rs"), "utf8");
    const body = rs.match(/pub const COMMIT_WORDS: &\[&str\] = &\[([\s\S]*?)\];/)?.[1] ?? "";
    const rust = [...body.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    expect(rust.length).toBeGreaterThan(10);
    expect([...COMMIT_WORDS].sort()).toEqual([...rust].sort());
  });

  test("every word on the page makes the reply guard stop a reply, and the length limit is where the guard puts it", () => {
    const page = boundaries().groups.find((g) => g.id === "reply")!.items.join("\n");
    for (const w of CONTACT_WORDS) {
      expect(page).toContain(w);
      expect(guard(reply(`好的呀，${w}我吧`)).action).toBe("ask");
    }
    expect(guard(reply("a".repeat(REPLY_MAX))).action).toBe("reply");
    expect(guard(reply("a".repeat(REPLY_MAX + 1))).action).toBe("ask");
    expect(page).toContain(String(REPLY_MAX));
  });

  test("every promise on the page is one the guard takes out of an answer", () => {
    const page = boundaries().groups.find((g) => g.id === "promises")!.items;
    expect(page).toEqual(PROMISE_NOTES);
    expect(guardPromises("我会提醒你明天发。")).toContain("提醒这类事我现在还做不到");
    expect(page.length).toBeGreaterThanOrEqual(4);
  });

  test("the groups have a title, a way it is enforced and something listed", () => {
    for (const g of boundaries().groups) {
      expect(g.title && g.summary && g.enforcedAt).toBeTruthy();
      expect(g.items.length).toBeGreaterThan(0);
    }
  });
});

describe("公约里的禁词", () => {
  test("a reply with a word the user's rule forbids goes to the user, whatever else is fine; other replies are untouched", () => {
    const r = guard(reply("这款我们是最低价哦"), ["最低价", "闺蜜价"]);
    expect(r.action).toBe("ask");
    expect(r.sensitive).toContain("最低价");
    expect(r.text).toBe("这款我们是最低价哦");
    expect(guard(reply("谢谢喜欢呀"), ["最低价"]).action).toBe("reply");
    expect(guard(reply("这款是最低价"), []).action).toBe("reply");
    // Not a case trick.
    expect(guard(reply("Best PRICE ever"), ["price"]).action).toBe("ask");
  });

  test("a caption with one is flagged for the user, who confirms every caption anyway", () => {
    const body = "周末带娃去了海边，沙子软软的，云很低，拍了很多照片，回来还想再去一次。";
    const flagged = captionGuard({ title: "海边看云", body: `${body}全网最低价的防晒霜`, reason: "" }, ["全网最"]);
    expect(flagged.flags.some((f) => f.includes("全网最"))).toBe(true);
    expect(captionGuard({ title: "海边看云", body, reason: "" }, ["全网最"]).flags).toEqual([]);
  });
});
