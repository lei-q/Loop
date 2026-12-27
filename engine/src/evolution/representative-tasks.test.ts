import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { representativeTasks } from "../../../shared/representative-tasks.ts";
import { representativeTask } from "./representative-tasks.ts";

test("固定只读任务逐一映射到对应应用的代表任务，参数和否定要求不误计", () => {
  const tasks = readFileSync(new URL("../../eval-dev/m1/echo-hand-m1-readonly.yaml", import.meta.url), "utf8");
  const matches = [...tasks.matchAll(/^  goal: (.+)\r?\n  app: (.+)$/gm)];
  assert.equal(matches.length, 9);
  for (const app of ["com.xingin.xhs", "com.ss.android.ugc.aweme"]) {
    const names = matches.filter((m) => m[2] === app).map((m) => representativeTask(app, m[1]!));
    assert.deepEqual(
      names.sort(),
      representativeTasks(app)
        .map((row) => row.name)
        .sort(),
    );
  }
  assert.equal(representativeTask("com.xingin.xhs", "搜索「评论和粉丝」"), "搜索并查看结果");
  assert.equal(representativeTask("com.xingin.xhs", "不要搜索「台灯」"), null);
  assert.equal(representativeTask("com.tencent.mm", "查找联系人「测试」并发送消息"), null);
  assert.equal(representativeTask("com.tencent.mm", "查找聊天记录"), "查找聊天记录");
  assert.equal(representativeTask("com.sankuai.meituan", "查看商家的商品列表"), "查看商品列表");
  assert.deepEqual(representativeTasks("other.app"), []);
});
