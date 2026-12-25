import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Perception, type RawFrame } from "./perception.ts";
import { pageFeatures } from "../execution/page-features.ts";

const frame = (over: Partial<RawFrame>): RawFrame => ({ treeXml: null, pkg: "com.demo", activity: null, png: null, screen: null, ...over });

test("微信聊天输入框与搜索框分离，同名搜索文字和输入内容不能改变回车权限", () => {
  const pkg = "com.tencent.mm";
  const inspect = (activity: string, top: number, extra: string) => new Perception().observe(frame({ pkg, activity,
    treeXml: '<hierarchy><node package="com.tencent.mm" bounds="[0,0][720,1280]">' +
      '<node package="com.tencent.mm" text="取消" bounds="[500,20][720,110]"/>' +
      '<node package="com.tencent.mm" text="联系人" bounds="[0,200][320,260]"/>' +
      '<node class="android.widget.EditText" package="com.tencent.mm" text="搜索" focused="true" bounds="[10,' + top + '][480,' + (top + 80) + ']"/>' +
      extra + '</node></hierarchy>',
  }));
  const chat = inspect(".ChattingUI", 980, '<node text="发送" package="com.tencent.mm" bounds="[500,980][720,1060]"/>');
  assert.equal(chat.pageKind, "chat");
  assert.equal(chat.inputRole, "chat");
  assert.equal(pageFeatures(chat), undefined);
  const search = inspect(".FTSMainUI", 32, "");
  assert.equal(search.inputRole, "search");
  assert.equal(search.pageKind, null);
  assert.ok(pageFeatures(search)?.input);
  assert.equal(inspect(".ChattingUI", 32, "").inputRole, undefined);
  assert.equal(inspect(".FTSMainUI", 32, '<node text="发送" package="com.tencent.mm" bounds="[500,980][720,1060]"/>').inputRole, undefined);
});

describe("感知：读屏失败时只有截图", () => {
  test("没有控件树但有截图：标记 screenOnly", () => {
    const o = new Perception().observe(frame({ png: new Uint8Array([1, 2, 3]), screen: { width: 1080, height: 2400 } }));
    assert.equal(o.screenOnly, true);
    assert.equal(o.raw?.png?.length, 3);
  });

  test("有控件树、或连截图都没有：不标记", () => {
    const xml = `<hierarchy><node class="android.widget.TextView" text="设置" bounds="[0,0][100,100]"/></hierarchy>`;
    assert.notEqual(new Perception().observe(frame({ treeXml: xml })).screenOnly, true);
    assert.notEqual(new Perception().observe(frame({})).screenOnly, true, "什么都没有时也不是 screenOnly");
  });
});
