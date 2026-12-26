import { test } from "node:test";
import assert from "node:assert/strict";
import { inspectPage } from "./app-page.ts";

function frame(pkg: string, content: string) {
  return {
    treeXml: '<hierarchy><node package="' + pkg + '" bounds="[0,0][720,1280]">' + content + "</node></hierarchy>",
    pkg,
    activity: ".Main",
    png: null,
    screen: null,
  };
}

test("微信现场验证只返回输入框语义与守卫结论，焦点不明或混合信号时停止", () => {
  const pkg = "com.tencent.mm";
  const node = (attrs: string) => '<node package="' + pkg + '" ' + attrs + "/>";
  const edit = (bounds: string) =>
    node('class="android.widget.EditText" focused="true" text="私人正文" bounds="' + bounds + '"');
  const send = node('text="发送" bounds="[500,980][720,1060]"');
  const chat = frame(pkg, edit("[20,980][480,1060]") + send);
  const search = frame(
    pkg,
    edit("[10,32][480,112]") +
      node('text="取消" bounds="[500,20][720,110]"') +
      node('text="联系人" bounds="[0,200][320,260]"'),
  );
  for (const [scene, page] of [
    ["chat", chat],
    ["search", search],
  ] as const) {
    assert.deepEqual(inspectPage(scene, page), { scene, focus: true, enter: "block", features: scene === "search" });
    assert.equal(inspectPage(scene, { ...page, treeXml: page.treeXml.replace('focused="true"', "") }), null);
  }
  assert.equal(inspectPage("search", chat), null);
  const foreignFocus = '<node package="other.app" class="android.widget.EditText" focused="true" bounds="[20,580][500,680]"/>';
  assert.equal(inspectPage("search", {
    ...search, treeXml: search.treeXml.replace('focused="true"', "").replace("</hierarchy>", foreignFocus + "</hierarchy>"),
  }), null);
  assert.equal(
    inspectPage("search", { ...search, treeXml: search.treeXml.replace("</hierarchy>", send + "</hierarchy>") }),
    null,
  );
});

test("美团现场验证须匹配左右栏或半屏，首页、错栏、遮挡及同区多容器均停止", () => {
  const pkg = "com.sankuai.meituan";
  const list = (bounds: string) => '<node package="' + pkg + '" scrollable="true" bounds="' + bounds + '"/>';
  const left = list("[0,200][180,1024]"),
    right = list("[180,200][720,1024]"),
    bottom = list("[0,600][720,1180]");
  assert.deepEqual(inspectPage("left", frame(pkg, left + right))?.bounds, [0, 200, 180, 1024]);
  assert.deepEqual(inspectPage("right", frame(pkg, left + right))?.bounds, [180, 200, 720, 1024]);
  assert.deepEqual(inspectPage("bottom", frame(pkg, bottom))?.bounds, [0, 600, 720, 1180]);
  assert.equal(
    inspectPage("bottom", { ...frame(pkg, bottom), activity: "com.meituan.android.pt.homepage.activity.MainActivity" }),
    null,
  );
  for (const nodes of [list("[0,201][720,1176]"), right, left + right + right, left + right + bottom]) {
    assert.equal(inspectPage("right", frame(pkg, nodes)), null);
  }
});
