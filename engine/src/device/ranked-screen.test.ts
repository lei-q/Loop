import assert from "node:assert/strict";
import { test } from "node:test";
import { parseUiTree } from "./ui-tree.ts";
import { rankedScreen } from "./ranked-screen.ts";

const xml = `<hierarchy><node class="android.widget.FrameLayout" package="com.xingin.xhs" bounds="[0,0][1440,2560]">
  <node text="综合" package="com.xingin.xhs" bounds="[0,200][100,260]"/>
  <node class="android.widget.FrameLayout" package="com.xingin.xhs" content-desc="笔记  看到很多人都更新比较慢了 来自小米粒 1" bounds="[15,1399][713,2425]"/>
  <node class="android.widget.FrameLayout" package="com.xingin.xhs" content-desc="笔记  垃圾作品集机构坑我 196000！！！ " bounds="[727,1404][1425,2425]"/>
</node></hierarchy>`;

test("小红书：从卡片 content-desc 读标题、作者、点赞；缺作者的项留空不猜", () => {
  const screen = rankedScreen(parseUiTree(xml), "com.xingin.xhs", 1440)!;
  assert.deepEqual(screen.rows, [
    { title: "看到很多人都更新比较慢了", author: "小米粒", likes: "1" },
    // 第二张卡片的 desc 里没有「来自作者 + 数字」：标题保留，作者和点赞留空，交给补录或继续观察，不猜 0。
    { title: "垃圾作品集机构坑我 196000！！！", author: "", likes: "" },
  ]);
});
