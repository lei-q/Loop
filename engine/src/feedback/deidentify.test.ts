import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { deidentifyEvents, redactText, residualPii } from "./deidentify.ts";

/**
 * 去标识管道（契约 §4.4、P2-10）：离开端侧的内容不能带个人信息。
 * 先按规则替换，再把替换过的内容过一遍残留检查——替换没盖住就拒绝上传，不是「尽力而为」。
 */

describe("去标识：逐类替换", () => {
  test("手机号、身份证、邮箱、订单号、地址、账号名各按类别替换", () => {
    const cases: Array<[string, string, string]> = [
      ["联系 13800138000 收货", "phone", "13800138000"],
      ["身份证 11010519491231002X", "id_card", "11010519491231002X"],
      ["邮箱 zhang.san@example.com", "email", "zhang.san@example.com"],
      ["订单号 202612110000123456", "order", "202612110000123456"],
      ["地址 上海市黄浦区南京东路100号", "address", "南京东路"],
      ["账号 @xiaohongshu_user", "handle", "xiaohongshu_user"],
    ];
    for (const [text, category, sentinel] of cases) {
      const r = redactText(text);
      assert.equal(r.hits[category as keyof typeof r.hits] >= 1, true, `${category} 没被识别：${text}`);
      assert.equal(r.text.includes(sentinel), false, `${category} 的值还在：${r.text}`);
      assert.match(r.text, /\[[^\]]+\]/, "替换成方括号标记");
    }
  });

  test("给了姓名清单才替换姓名：没有清单不猜", () => {
    const text = "收货人张三，电话 13800138000";
    assert.equal(redactText(text).text.includes("张三"), true, "没有清单时不猜姓名");
    const withNames = redactText(text, ["张三"]);
    assert.equal(withNames.text.includes("张三"), false);
    assert.equal(withNames.hits.name, 1);
  });

  test("同一段文字里多类混排：都替换，计数分开", () => {
    const r = redactText("张三 13800138000 上海市黄浦区南京东路100号 202612110000123456", ["张三"]);
    assert.equal(r.text.includes("13800138000"), false);
    assert.equal(r.text.includes("南京东路"), false);
    assert.equal(r.text.includes("202612110000123456"), false);
    assert.equal(r.text.includes("张三"), false);
    assert.deepEqual([r.hits.phone, r.hits.address, r.hits.order, r.hits.name], [1, 1, 1, 1]);
  });
});

describe("去标识：轨迹事件", () => {
  const ev = (seq: number, type: string, payload: Record<string, unknown>) =>
    ({ event_id: `e${seq}`, schema_version: 1, type, run_id: "run-1", seq, ts: "2026-12-11T10:00:00.000Z", scope: { kind: "account", account_id: "acc" }, device_id: null, source: "execution", causation_id: null, subgoal_id: "task", payload }) as never;

  test("任务描述与模型输出里的个人信息被清掉；结构字段原样保留", () => {
    const events = [
      ev(1, "RunStarted", { trigger: "user", task_template: null, task_text: "给张三 13800138000 发消息", mode: "learning", playbook_id: null, pending_action_id: null }),
      ev(2, "ModelCalled", { role: "execution_decision", model: "m", input_refs: [], input_summary: "", output: "已发给 13800138000", tokens: { input: 1, output: 1 }, cost: 0, latency_ms: 1, timed_out: false }),
    ];
    const r = deidentifyEvents(events, { names: ["张三"] });
    const out = JSON.stringify(r.events);
    assert.equal(out.includes("13800138000"), false);
    assert.equal(out.includes("张三"), false);
    assert.equal((r.events[0] as never as { event_id: string }).event_id, "e1", "结构字段不动");
    assert.equal((r.events[1] as never as { payload: { model: string } }).payload.model, "m", "非个人信息的普通字段不动");
    assert.equal(r.report.total >= 2, true);
    assert.equal(r.report.byCategory.phone, 2);
  });

  test("不修改传入的事件（纯函数）", () => {
    const e = ev(1, "RunStarted", { trigger: "user", task_template: null, task_text: "13800138000", mode: "learning", playbook_id: null, pending_action_id: null });
    const events = [e];
    deidentifyEvents(events, {});
    assert.equal(JSON.stringify(events).includes("13800138000"), true, "原数组不被改写");
  });
});

describe("去标识：残留检查", () => {
  test("能发现残留的个人信息类别", () => {
    assert.deepEqual(residualPii("打 13800138000"), ["phone"]);
    assert.deepEqual(residualPii("普通文字，没有个人信息"), []);
  });

  test("替换后的文字没有残留", () => {
    const r = redactText("电话 13800138000，邮箱 a@b.com");
    assert.deepEqual(residualPii(r.text), []);
  });
});
