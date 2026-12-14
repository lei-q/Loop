import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { EdgeAction } from "./page-graph.ts";
import { fillTemplate, instantiate, isParamToken, paramIndexOf, paramToken, templateOf } from "./playbook.ts";

/**
 * 多参数模板（P1-4）：任务里可能有两个对象值（搜谁、发给谁），
 * 模板与动作占位都要能区分是第几个参数，否则复用时会一律填第一个。
 */

describe("多参数模板", () => {
  test("单个参数：保持原来的 {参数}，旧流程继续可用", () => {
    assert.deepEqual(templateOf("在小红书搜索“露营”，告诉我第一条"), {
      template: "在小红书搜索“{参数}”，告诉我第一条",
      params: ["露营"],
    });
  });

  test("两个参数：模板用 {参数1}/{参数2} 区分", () => {
    assert.deepEqual(templateOf("在小红书搜索“露营”并关注“阿远”"), {
      template: "在小红书搜索“{参数1}”并关注“{参数2}”",
      params: ["露营", "阿远"],
    });
  });

  test("同样的结构、不同的值：生成同一个模板（这样才能召回）", () => {
    const a = templateOf("在小红书搜索“露营”并关注“阿远”");
    const b = templateOf("在小红书搜索“咖啡”并关注“老王”");
    assert.equal(a.template, b.template);
    assert.deepEqual(b.params, ["咖啡", "老王"]);
  });

  test("动作占位按参数序号：第二个参数填进 {{参数2}}", () => {
    const action: EdgeAction = { primitive: "act.input", args: { text: paramToken(1, 2) }, target: null };
    assert.deepEqual(instantiate(action, ["咖啡", "老王"]).args, { text: "老王" });
    const first: EdgeAction = { primitive: "act.input", args: { text: paramToken(0, 2) }, target: null };
    assert.deepEqual(instantiate(first, ["咖啡", "老王"]).args, { text: "咖啡" });
  });

  test("单参数动作仍用 {{参数}}，旧流程照常展开", () => {
    const action: EdgeAction = { primitive: "act.input", args: { text: paramToken(0, 1) }, target: null };
    assert.equal(action.args["text"], "{{参数}}");
    assert.deepEqual(instantiate(action, ["露营"]).args, { text: "露营" });
  });

  test("占位识别：能认出序号，也能拒绝不是占位的文字", () => {
    assert.equal(isParamToken("{{参数}}"), true);
    assert.equal(isParamToken("{{参数2}}"), true);
    assert.equal(isParamToken("露营"), false);
    assert.equal(paramIndexOf("{{参数}}"), 0);
    assert.equal(paramIndexOf("{{参数2}}"), 1);
  });

  test("模板填空：编号占位各填各的，不串位", () => {
    assert.equal(fillTemplate("搜索“{参数1}”并关注“{参数2}”", ["测试1", "测试2"]), "搜索“测试1”并关注“测试2”");
    assert.equal(fillTemplate("搜索“{参数}”", ["露营"]), "搜索“露营”");
  });
});
