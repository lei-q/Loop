import assert from "node:assert/strict";
import test from "node:test";
import { findPopup } from "./popups.ts";
import type { UiNode } from "./ui-tree.ts";

function node(init: Partial<UiNode> = {}): UiNode {
  return {
    depth: 1,
    parent: 0,
    className: "android.widget.Button",
    resourceId: "",
    text: "",
    contentDesc: "",
    packageName: "com.xingin.xhs",
    clickable: true,
    focused: false,
    password: false,
    bounds: [100, 1000, 980, 1100],
    ...init,
  };
}

function screen(pkg: string, ...kids: UiNode[]): UiNode[] {
  const root = node({
    depth: 0,
    parent: -1,
    className: "android.widget.FrameLayout",
    packageName: pkg,
    clickable: false,
    text: "",
    bounds: [0, 0, 1080, 1920],
  });
  return [root, ...kids];
}

test("系统权限弹窗点「允许」", () => {
  const nodes = screen(
    "com.google.android.permissioncontroller",
    node({ text: "允许“小红书”发送通知吗？", clickable: false, bounds: [100, 800, 980, 900] }),
    node({ text: "允许" }),
    node({ text: "不允许", bounds: [100, 1120, 980, 1220] }),
  );
  const hit = findPopup(nodes, "com.google.android.permissioncontroller");
  assert.equal(hit?.button, "允许");
  assert.deepEqual([hit!.x, hit!.y], [540, 1050]);
});

test("系统弹窗优先「仅在使用中允许」而不是拒绝", () => {
  const nodes = screen(
    "com.android.permissioncontroller",
    node({ text: "仅在使用中允许", bounds: [100, 1000, 980, 1100] }),
    node({ text: "拒绝", bounds: [100, 1120, 980, 1220] }),
  );
  assert.equal(findPopup(nodes, "com.android.permissioncontroller")?.button, "仅在使用中允许");
});

test("广告倒计时与更新提示：generic 时才关", () => {
  const ad = screen("com.xingin.xhs", node({ text: "跳过 3", bounds: [900, 80, 1040, 140] }));
  assert.equal(findPopup(ad, "com.xingin.xhs")?.button, "跳过");
  assert.deepEqual([findPopup(ad, "com.xingin.xhs")!.x, findPopup(ad, "com.xingin.xhs")!.y], [970, 110]);

  const upd = screen(
    "com.xingin.xhs",
    node({ text: "发现新版本", clickable: false, bounds: [100, 700, 980, 800] }),
    node({ text: "立即更新", bounds: [560, 1100, 980, 1200] }),
    node({ text: "以后再说", bounds: [100, 1100, 520, 1200] }),
  );
  assert.equal(findPopup(upd, "com.xingin.xhs")?.button, "以后再说");
  // 非 generic：只认系统弹窗，App 内的更新提示不碰
  assert.equal(findPopup(upd, "com.xingin.xhs", { generic: false }), null);
});

test("信息流里带「关闭」字样的大卡片不算弹窗按钮", () => {
  const feed = screen(
    "com.xingin.xhs",
    node({ text: "如何关闭推送通知", bounds: [0, 400, 540, 700] }),
    node({ text: "首页", bounds: [0, 1800, 200, 1900] }),
  );
  assert.equal(findPopup(feed, "com.xingin.xhs"), null);
});

test("App 内的「允许」不点：只有系统包才算权限弹窗", () => {
  const inapp = screen("com.xingin.xhs", node({ text: "允许" }));
  assert.equal(findPopup(inapp, "com.xingin.xhs"), null);
});

test("禁用的按钮不点", () => {
  const nodes = screen(
    "com.google.android.permissioncontroller",
    node({ text: "允许", enabled: false }),
    node({ text: "不允许", bounds: [100, 1120, 980, 1220] }),
  );
  assert.equal(findPopup(nodes, "com.google.android.permissioncontroller"), null);
});

test("额外提交词所在的按钮不点", () => {
  const nodes = screen(
    "com.xingin.xhs",
    node({ text: "青少年模式", clickable: false, bounds: [100, 700, 980, 800] }),
    node({ text: "我知道了" }),
  );
  assert.equal(findPopup(nodes, "com.xingin.xhs", { avoid: ["我知道了"] }), null);
  assert.equal(findPopup(nodes, "com.xingin.xhs")?.button, "我知道了");
});

test("读不出控件树时没有弹窗可点", () => {
  assert.equal(findPopup([], "com.xingin.xhs"), null);
});

test("文字在不可点子控件里时，点它的可点父容器", () => {
  const box = node({ className: "android.widget.LinearLayout", text: "", bounds: [800, 80, 1040, 160], clickable: true });
  const label = node({ parent: 1, depth: 2, className: "android.widget.TextView", text: "跳过", bounds: [820, 90, 1020, 150], clickable: false });
  const nodes = [...screen("com.xingin.xhs", box), label];
  const hit = findPopup(nodes, "com.xingin.xhs");
  assert.equal(hit?.button, "跳过");
  assert.deepEqual([hit!.x, hit!.y], [920, 120]);
});

test("真机 Android 15 录音权限框：优先持久授权，不选一次性", () => {
  // 2026-12-14 真机取到的原样文案（com.larus.nova，麦克风）
  const nodes = screen(
    "com.android.permissioncontroller",
    node({ text: "要允许“豆包”录音吗？", clickable: false, bounds: [80, 900, 1000, 1100] }),
    node({ text: "仅在使用该应用时允许", bounds: [80, 1150, 1000, 1250] }),
    node({ text: "仅限这一次", bounds: [80, 1270, 1000, 1370] }),
    node({ text: "不允许", bounds: [80, 1390, 1000, 1490] }),
  );
  assert.equal(findPopup(nodes, "com.android.permissioncontroller")?.button, "仅在使用该应用时允许");
});
