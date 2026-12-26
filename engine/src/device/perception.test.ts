import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Perception, type RawFrame } from "./perception.ts";
import { pageFeatures } from "../execution/page-features.ts";

const frame = (over: Partial<RawFrame>): RawFrame => ({ treeXml: null, pkg: "com.demo", activity: null, png: null, screen: null, ...over });

test("抖音半屏评论容器缺少滚动标志时按结构核对，额外弹窗仍需处理", () => {
  const pkg = "com.ss.android.ugc.aweme";
  const node = (attrs: string) => '<node package="' + pkg + '" ' + attrs + "/>";
  const list = node(
    'class="androidx.recyclerview.widget.RecyclerView" resource-id="app:id/list" scrollable="false" bounds="[0,500][720,1120]"',
  );
  const xml =
    '<hierarchy><node package="' +
    pkg +
    '" bounds="[0,0][720,1280]">' +
    node('content-desc="关闭" clickable="true" resource-id="app:id/back_btn" bounds="[640,300][700,370]"') +
    node('text="评论 12" bounds="[20,380][120,460]"') +
    list +
    node('class="android.widget.EditText" focused="false" bounds="[20,1150][610,1260]"') +
    "</node></hierarchy>";
  const inspect = (treeXml: string) => new Perception().observe(frame({ pkg, treeXml }));
  assert.equal(inspect(xml).elements?.filter((e) => e.scrollable).length, 1);
  assert.ok(!inspect(xml).popupDismiss);
  for (const other of [
    xml.replace("评论 12", "评论设置"),
    xml.replace('focused="false"', 'focused="true"'),
    xml.replace(list, list.repeat(2)),
  ]) {
    assert.equal(
      inspect(other).elements?.some((e) => e.scrollable),
      false,
    );
  }
  const overlay = xml.replace(list, list + node('text="关闭" clickable="true" bounds="[400,500][500,600]"'));
  assert.equal(inspect(overlay).popupDismiss?.x, 450);
});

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
