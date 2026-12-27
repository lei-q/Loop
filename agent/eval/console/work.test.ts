import { test, expect } from "bun:test";
import { changeWork } from "./work";
import { lensApi, type LensDetail } from "./lens-api";
import type { Store } from "./domain";
import type { Row } from "./skill-library";

test("任务以真实请求和建议建单，不复制请求数据，复查已审核的技能版本", async () => {
  const s = { work: [] } as unknown as Store;
  const list = await lensApi(true, { op: "list" });
  if (!("pool" in list) || !list.pool) throw Error("缺少示例");
  const { finding: f, ids } = list.pool[0];
  const row = { key: "general/check", candidate: "one", current: "zero" } as Row;
  const go = (op: string, data: object = {}) =>
    changeWork(
      s,
      {
        op,
        id: s.work?.[0]?.id,
        run: ids[0],
        call: f.call,
        code: f.code,
        title: "不可信标题",
        note: "记录",
        who: "检查人",
        ...data,
      },
      async (id) => (await lensApi(true, { op: "show", id })) as LensDetail,
      () => ({ assets: [], rows: [row] }),
    );
  await expect(go("create", { code: "unlisted" })).rejects.toThrow("变化");
  await go("create");
  await go("create");
  expect(s.work).toHaveLength(1);
  const task = s.work![0];
  expect(task.title).toBe(f.title);
  expect(task).not.toHaveProperty("question");
  await expect(go("pass")).rejects.toThrow("顺序");
  await expect(go("submit", { link: row.key, rev: "outdated" })).rejects.toThrow("保存候选");
  await go("submit", { link: row.key, rev: "one" });
  row.candidate = "two";
  await expect(go("approve")).rejects.toThrow("版本已变化");
  await go("return");
  await go("submit", { link: row.key, rev: "two" });
  await go("approve");
  await expect(go("pass", { test: "通过" })).rejects.toThrow("对照");
  row.candidate = undefined;
  await expect(go("pass", { test: "通过", control: "通过" })).rejects.toThrow("版本已变化");
  row.current = "two";
  await go("pass", { test: "通过", control: "通过" });
  expect(task.state).toBe("closed");
  await go("reopen");
  await go("submit", { link: "code", rev: "v3" });
  expect(task.rev).toBe("v3");
  await go("return");
  await go("dismiss");
  expect(task.state).toBe("closed");
});
