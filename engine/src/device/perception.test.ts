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

test("微信语音输入、聊天过渡页和超长会话均不产生公共页面特征", () => {
  const pkg = "com.tencent.mm";
  const observe = (activity: string, extra: string) => new Perception().observe(frame({
    pkg, activity,
    treeXml: '<hierarchy><node package="com.tencent.mm" bounds="[0,0][720,1280]">' +
      '<node package="com.tencent.mm" text="搜索" clickable="true" bounds="[540,15][700,90]"/>' + extra + '</node></hierarchy>',
  }));
  const voice = '<node package="com.tencent.mm" content-desc="按住 说话" bounds="[80,1000][530,1150]"/>';
  const messages = '<node package="com.tencent.mm" text="消息" bounds="[40,140][500,210]"/>'.repeat(130);
  const editor = '<node package="com.tencent.mm" class="android.widget.EditText" focused="true" bounds="[20,940][590,1040]"/>';
  const home = observe(".LauncherUI", "");
  assert.deepEqual(pageFeatures(home)?.anchors, ["搜索"]);
  for (const page of [observe(".ChattingUI", ""), observe(".LauncherUI", voice), observe(".LauncherUI", messages + editor)]) {
    assert.equal(pageFeatures(page), undefined);
  }
});

test("微信搜索角色要求焦点和可见控件属于同一页面，排除越界、禁用和遮盖输入", () => {
  const pkg = "com.tencent.mm";
  const field = '<node package="com.tencent.mm" class="android.widget.EditText" bounds="[20,20][480,100]"/>';
  const cancel = '<node package="com.tencent.mm" text="取消" bounds="[500,20][700,100]"/>';
  const labels = '<node package="com.tencent.mm" text="联系人" bounds="[0,160][320,230]"/>';
  const overlay = '<node package="other.app" class="android.widget.EditText" focused="true" bounds="[50,500][620,580]"/>';
  const inspect = (body: string) => new Perception().observe(frame({
    pkg, activity: ".FTSMainUI",
    treeXml: '<hierarchy><node package="com.tencent.mm" bounds="[0,0][720,1280]">' + body + '</node></hierarchy>',
  }));
  assert.equal(inspect(field + cancel + labels).inputRole, "search");
  for (const body of [
    field + cancel + labels + overlay,
    field + cancel + labels.replace("320,230", "0,160"),
    field + cancel.replace('text="取消"', 'text="取消" enabled="false"') + labels,
    field.replace("20,20][480,100", "800,20][920,100") + cancel + labels,
    field + cancel + labels + '<node package="com.tencent.mm" password="true" bounds="[0,260][620,360]"/>',
  ]) {
    const page = inspect(body);
    assert.equal(page.inputRole, undefined);
    assert.equal(pageFeatures(page), undefined);
  }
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
