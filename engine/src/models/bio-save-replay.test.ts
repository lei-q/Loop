import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseUiTree, screenElements, visibleTexts } from "../device/ui-tree.ts";
import type { Observation, PlannerView } from "../execution/loop.ts";
import { parseDecision, toStep } from "./planner.ts";

// 五条简介轨迹的脱敏投影：只保留点击序号、元素编号和 XML 里的 enabled 状态。
// 元素编号均为 2；不复制原始控件树、简介内容、截图或模型输出。
const samples = [
  { run: "task-1796793570081", disabled: [44, 54, 63, 88, 128], enabled: [] },
  { run: "task-1796782989562", disabled: [71, 76, 87, 93, 118, 124, 129], enabled: [39] },
  { run: "task-1796783274105", disabled: [89, 114, 128, 133], enabled: [49] },
  { run: "task-1796784489907", disabled: [], enabled: [49] },
  { run: "task-1796784728371", disabled: [], enabled: [49] },
] as const;

function replaySave(enabled: boolean) {
  const nodes = parseUiTree(`<hierarchy rotation="0">
    <node class="android.widget.FrameLayout" bounds="[0,0][1440,2560]">
      <node content-desc="返回" clickable="true" bounds="[45,100][120,180]" />
      <node class="android.widget.TextView" text="编辑简介" bounds="[600,119][840,174]" />
      <node class="android.widget.TextView" text="保存" clickable="true" enabled="${enabled}" bounds="[1299,119][1395,174]" />
    </node>
  </hierarchy>`);
  const elements = screenElements(nodes);
  const decision = parseDecision('{"action":"tap","element":2,"reason":"保存简介"}');
  assert.ok(typeof decision !== "string");
  assert.equal(elements[2]?.text, "保存");
  const obs: Observation = { package: "test.app", activity: "BioEditor", fingerprint: null, texts: visibleTexts(nodes), inputFocused: false, composerText: null, pageKind: null, elements };
  return toStep(decision, obs, elements, {} as PlannerView);
}

describe("历史简介轨迹回归：保存按钮", () => {
  for (const { run, disabled, enabled } of samples) {
    for (const seq of disabled) {
      test(`${run} @${seq}：禁用时不生成点击`, () => {
        const result = replaySave(false);
        assert.equal(typeof result, "string");
        assert.match(String(result), /编号 2.*已禁用/);
      });
    }
    for (const seq of enabled) {
      test(`${run} @${seq}：可用时仍生成保存点击`, () => {
        const result = replaySave(true);
        assert.ok(typeof result !== "string" && result.kind === "act");
        assert.equal(result.action.primitive, "act.tap");
        assert.equal(result.action.target?.text, "保存");
        assert.deepEqual(result.action.target?.bounds, [1299, 119, 1395, 174]);
      });
    }
  }
});
