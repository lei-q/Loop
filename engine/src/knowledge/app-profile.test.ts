import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { AppProfiles, DEFAULT_PROFILES } from "./app-profile.ts";
import { KnowledgeStore } from "./store.ts";

/**
 * app profile（P1-5）：栏目标签这类 app 知识放知识库，不放安全治理的规则里。
 */

describe("app profile", () => {
  test("默认 profile：小红书有一行栏目名", () => {
    const p = new AppProfiles();
    assert.deepEqual(p.sectionTabs("com.xingin.xhs"), ["笔记", "评论", "收藏", "赞过"]);
  });

  test("没有配置的 app：空表，不做栏目豁免（宁可多拦）", () => {
    const p = new AppProfiles();
    assert.deepEqual(p.sectionTabs("com.example.unknown"), []);
    assert.deepEqual(p.sectionTabs(null), []);
  });

  test("知识库里的配置覆盖默认值：app 改版只改配置，不改代码", () => {
    const dir = mkdtempSync(join(tmpdir(), "profiles-"));
    writeFileSync(join(dir, "app-profiles.json"), JSON.stringify([{ app: "com.xingin.xhs", sectionTabs: ["作品", "收藏"] }, { app: "com.demo", sectionTabs: ["全部"] }]));
    const store = KnowledgeStore.open(dir);
    assert.deepEqual(store.sectionTabs("com.xingin.xhs"), ["作品", "收藏"]);
    assert.deepEqual(store.sectionTabs("com.demo"), ["全部"]);
  });

  test("默认 profile 的条目结构完整", () => {
    for (const p of DEFAULT_PROFILES) {
      assert.equal(typeof p.app, "string");
      assert.ok(Array.isArray(p.sectionTabs) && p.sectionTabs.length > 0);
    }
  });
});
