import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ListMerger } from "./list-merge.ts";

const it = (title: string, ...more: string[]) => ({ title, texts: [title, ...more] });

describe("数列表时跨屏合并条目（小红书：模型拿到全部文字仍漏数）", () => {
  test("按首次出现顺序去重；滑出屏幕的条目保留；只露出一部分的条目取文字多的那次", () => {
    const m = new ListMerger();
    m.add({ items: [it("账号与安全"), it("通用设置"), it("隐私设置"), it("关于小红书")], headers: [], reliable: true });
    m.add({ items: [it("隐私设置"), it("关于小红书"), it("切换账号"), it("退出登录")], headers: [], reliable: true });
    const r = m.result();
    assert.deepEqual(r.items.map((x) => x.title), ["账号与安全", "通用设置", "隐私设置", "关于小红书", "切换账号", "退出登录"]);
    assert.equal(r.reliable, true);
    const p = new ListMerger();
    p.add({ items: [it("自动刷新")], headers: [], reliable: true });
    p.add({ items: [it("自动刷新", "开启后，较长时间返回首页将自动刷新")], headers: [], reliable: true });
    assert.deepEqual(p.result().items[0]!.texts.length, 2);
  });

  test("屏幕底部只露出的分组标题被当成条目，别的屏认出它是标题就去掉（通用设置的“其他”）", () => {
    const m = new ListMerger();
    m.add({ items: [it("字体大小"), it("其他")], headers: ["显示"], reliable: true });
    m.add({ items: [it("发布时提前上传视频")], headers: ["其他"], reliable: true });
    assert.deepEqual(m.result().items.map((x) => x.title), ["字体大小", "发布时提前上传视频"]);
  });

  test("有一屏结构被拍平（美团 React Native 页面），整体不可靠", () => {
    const m = new ListMerger();
    m.add({ items: [it("a")], headers: [], reliable: true });
    m.add({ items: [it("b")], headers: [], reliable: false });
    assert.equal(m.result().reliable, false);
    assert.equal(new ListMerger().result().reliable, false);
  });
});
