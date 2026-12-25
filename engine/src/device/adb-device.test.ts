import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AdbOutput, AdbRunner } from "./adb.ts";
import { assertPackage, shQuote } from "./adb.ts";
import { AdbDevice } from "./adb-device.ts";
import { fingerprint, focusedInput, listItems, locate, parseResumedActivity, parseUiTree, visibleTexts, screenElements, screenSize } from "./ui-tree.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function tree(items: string[], opts: { composer?: string; focused?: boolean; password?: boolean; sendId?: string } = {}): string {
  const list = items
    .map((t, i) => `<node index="${i}" text="${t}" resource-id="com.xingin.xhs:id/item_title" class="android.widget.TextView" package="com.xingin.xhs" content-desc="" clickable="true" focused="false" password="false" bounds="[0,${200 + i * 100}][1080,${300 + i * 100}]" />`)
    .join("");
  return `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">
<node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="com.xingin.xhs" content-desc="" clickable="false" focused="false" password="false" bounds="[0,0][1080,2400]">
<node index="0" text="" resource-id="com.xingin.xhs:id/list" class="androidx.recyclerview.widget.RecyclerView" package="com.xingin.xhs" content-desc="" clickable="false" focused="false" password="false" bounds="[0,100][1080,2000]">${list}</node>
<node index="1" text="${opts.composer ?? ""}" resource-id="com.xingin.xhs:id/input" class="android.widget.EditText" package="com.xingin.xhs" content-desc="" clickable="true" focused="${opts.focused ? "true" : "false"}" password="${opts.password ? "true" : "false"}" bounds="[0,2100][900,2200]" />
<node index="2" text="" resource-id="${opts.sendId ?? "com.xingin.xhs:id/btn_send_icon"}" class="android.widget.ImageView" package="com.xingin.xhs" content-desc="发送" clickable="true" focused="false" password="false" bounds="[900,2100][1080,2200]" />
</node></hierarchy>`;
}

test("设置页被裁掉的文字不进入裁判、列表或可点击父节点", () => {
  const nodes = parseUiTree(`<hierarchy><node clickable="true" bounds="[0,0][1440,2560]">
    <node text="提示音和振动" bounds="[216,324][576,65]"/>
    <node content-desc="旧条目" bounds="[0,0][0,15]"/>
    <node text="显示" bounds="[216,324][336,329]"/>
    <node text="壁纸" bounds="[216,505][336,593]"/>
  </node></hierarchy>`);
  assert.deepEqual(visibleTexts(nodes), ["显示", "壁纸"]);
  assert.equal(screenElements(nodes)[0]?.text, "显示 壁纸");
  assert.doesNotMatch(JSON.stringify(listItems(nodes)), /提示音和振动|旧条目/);
});

const DUMPSYS = `ACTIVITY MANAGER ACTIVITIES (dumpsys activity activities)
  topResumedActivity=ActivityRecord{a1b2c3 u0 com.xingin.xhs/.chat.ChatActivity t42}
`;

/** 假 adb：按命令前缀返回预设输出，并记录所有调用。 */
class FakeAdb implements AdbRunner {
  readonly calls: string[][] = [];
  xml = tree(["露营装备", "帐篷推荐"]);
  dumpFailures = 0;
  comboFails = false;
  ime = "com.android.adbkeyboard/.AdbIME";
  imeSetFails = false;
  wmSize = "Physical size: 720x1612\n";
  resolveOutput = "priority=0 preferredOrder=0\ncom.sankuai.meituan/com.meituan.android.MainActivity";
  async run(args: string[]): Promise<AdbOutput> {
    this.calls.push(args);
    const cmd = args.join(" ");
    const ok = (s: string | Buffer = ""): AdbOutput => ({ stdout: Buffer.isBuffer(s) ? s : Buffer.from(s), stderr: "", code: 0 });
    if (cmd.startsWith("shell uiautomator dump")) {
      if (this.dumpFailures > 0) {
        this.dumpFailures--;
        return ok("ERROR: could not get idle state.");
      }
      return ok("UI hierchary dumped to: /sdcard/__agent_ui.xml");
    }
    if (cmd.startsWith("exec-out cat")) return ok(this.xml);
    if (cmd.startsWith("shell dumpsys activity activities")) return ok(DUMPSYS);
    if (cmd.startsWith("exec-out screencap")) return ok(PNG);
    if (cmd === "shell settings get secure default_input_method") return ok(`${this.ime}\n`);
    if (cmd.startsWith("shell ime set ")) {
      if (!this.imeSetFails) this.ime = args.at(-1)!;
      return ok("");
    }
    if (cmd.startsWith("shell cmd package resolve-activity")) return ok(this.resolveOutput);
    if (cmd === "shell wm size") return ok(this.wmSize);
    if (cmd.startsWith("shell input keycombination") && this.comboFails) return { stdout: Buffer.from(""), stderr: "Error: Unknown command: keycombination", code: 1 };
    return ok("");
  }
  last(): string {
    return this.calls.at(-1)!.join(" ");
  }
}

/** 假 adb：可以按命令触发「逐字删除真的清掉了内容」，用来模拟组合键不生效但退格可用的设备。 */
class ScriptedAdb extends FakeAdb {
  onBackspace?: () => void;
  override async run(args: string[]): Promise<AdbOutput> {
    if (args.join(" ").startsWith("shell input keyevent 123")) this.onBackspace?.();
    return super.run(args);
  }
}

const noSleep = async () => {};

/** 一组命令是否按顺序出现过（清空之后会多一次读回，不能再断言「最后两条」）。 */
function hasInOrder(calls: string[][], seq: string[]): boolean {
  let i = 0;
  for (const c of calls) {
    if (c.join(" ") === seq[i]) i++;
    if (i === seq.length) return true;
  }
  return false;
}

describe("控件树解析", () => {
  test("解析文字、焦点输入框与坐标，并解码实体", () => {
    const nodes = parseUiTree(tree(["A &amp; B", "帐篷"], { composer: "你好", focused: true }));
    assert.deepEqual(visibleTexts(nodes).slice(0, 3), ["A & B", "帐篷", "你好"]);
    assert.equal(focusedInput(nodes)?.text, "你好");
    assert.deepEqual(locate(nodes, { resource_id: "com.xingin.xhs:id/btn_send_icon" })?.bounds, [900, 2100, 1080, 2200]);
    assert.equal(locate(nodes, { text: "帐篷" })?.depth, 2);
  });

  test("密码框内容不收集", () => {
    const nodes = parseUiTree(tree([], { composer: "secret123", focused: true, password: true }));
    assert.ok(!visibleTexts(nodes).includes("secret123"));
  });

  test("页面指纹：只看骨架，不看文字与列表长度", () => {
    const fp = (xml: string, act = ".chat.ChatActivity") => fingerprint("com.xingin.xhs", act, parseUiTree(xml));
    assert.equal(fp(tree(["a", "b"])), fp(tree(["c", "d", "e", "f"])));
    assert.notEqual(fp(tree(["a"])), fp(tree(["a"], { sendId: "com.xingin.xhs:id/btn_publish" })));
    assert.notEqual(fp(tree(["a"])), fp(tree(["a"]), ".home.HomeActivity"));
  });

  test("从 dumpsys 解析前台 activity（新旧两种写法）", () => {
    assert.deepEqual(parseResumedActivity(DUMPSYS), { package: "com.xingin.xhs", activity: "com.xingin.xhs.chat.ChatActivity" });
    assert.deepEqual(parseResumedActivity("    mResumedActivity: ActivityRecord{1 u0 com.sankuai.meituan/com.meituan.Main t1}"), {
      package: "com.sankuai.meituan",
      activity: "com.meituan.Main",
    });
    assert.equal(parseResumedActivity("nothing"), null);
  });
});

describe("观察器", () => {
  test("返回结构化观察结果，并附带控件树与截图原件", async () => {
    const adb = new FakeAdb();
    adb.xml = tree(["露营"], { composer: "周末去吗", focused: true });
    const obs = await new AdbDevice(adb, { screenshots: true, sleep: noSleep }).observe();
    assert.equal(obs.package, "com.xingin.xhs");
    assert.equal(obs.activity, "com.xingin.xhs.chat.ChatActivity");
    assert.equal(obs.inputFocused, true);
    assert.equal(obs.composerText, "周末去吗");
    assert.match(obs.fingerprint ?? "", /^[0-9a-f]{16}$/);
    assert.ok(obs.raw?.treeXml?.includes("<hierarchy"));
    assert.deepEqual(Buffer.from(obs.raw!.png!), PNG);
  });

  test("导出控件树失败时重试一次；不开截图时不调用 screencap", async () => {
    const adb = new FakeAdb();
    adb.dumpFailures = 1;
    const obs = await new AdbDevice(adb, { sleep: noSleep }).observe();
    assert.ok(obs.texts.includes("露营装备"));
    assert.equal(adb.calls.filter((c) => c.join(" ").startsWith("shell uiautomator dump")).length, 2);
    assert.ok(!adb.calls.some((c) => c.includes("screencap")));
  });

  test("两次都失败：控件树为空，指纹为 null，但不抛错", async () => {
    const adb = new FakeAdb();
    adb.dumpFailures = 2;
    const obs = await new AdbDevice(adb, { sleep: noSleep }).observe();
    assert.equal(obs.fingerprint, null);
    assert.deepEqual(obs.texts, []);
    assert.equal(obs.raw?.treeXml, null);
  });

  test("控件树抓不到时，屏幕尺寸取自 wm size（真机：美团外卖首页，滑动按默认 1080x2400 算，起点落在屏幕外）", async () => {
    const adb = new FakeAdb();
    adb.dumpFailures = 2;
    const dev = new AdbDevice(adb, { sleep: noSleep });
    assert.deepEqual((await dev.observe()).screen, { width: 720, height: 1612 });
    adb.dumpFailures = 2;
    await dev.observe();
    assert.equal(adb.calls.filter((c) => c.join(" ") === "shell wm size").length, 1, "只查一次，之后用缓存");
  });

  test("wm size 有 Override size 时以它为准", async () => {
    const adb = new FakeAdb();
    adb.dumpFailures = 2;
    adb.wmSize = "Physical size: 1440x3200\nOverride size: 1080x2400\n";
    assert.deepEqual((await new AdbDevice(adb, { sleep: noSleep }).observe()).screen, { width: 1080, height: 2400 });
  });
});

describe("执行器", () => {
  const dev = (adb: FakeAdb, opts = {}) => new AdbDevice(adb, { sleep: noSleep, ...opts });

  test("按标识在当前界面重新定位后点击控件中心", async () => {
    const adb = new FakeAdb();
    const r = await dev(adb).execute("act.tap", {}, { resource_id: "com.xingin.xhs:id/btn_send_icon" });
    assert.equal(r.ok, true);
    assert.equal(adb.last(), "shell input tap 990 2150");
  });

  test("定位过期、同名、禁用或不支持长按时都不退回旧坐标", async () => {
    const adb = new FakeAdb();
    const tap = (longPress = false) => dev(adb).execute("act.tap", { longPress }, { text: "选项", bounds: [0, 200, 1080, 300] });
    assert.equal((await tap()).errorCode, "element_stale");
    adb.xml = tree(["选项", "选项"]);
    assert.equal((await tap()).ok, false);
    adb.xml = tree(["选项"]).replace('text="选项"', 'text="选项" enabled="false"');
    assert.equal((await tap()).ok, false);
    adb.xml = tree(["选项"]);
    assert.equal((await tap(true)).ok, false);
    assert.equal(adb.calls.some(c => c[1] === "input"), false);
    adb.xml = adb.xml.replace('text="选项"', 'text="选项" long-clickable="true"');
    assert.equal((await tap(true)).ok, true);
    assert.equal(adb.last(), "shell input swipe 540 250 540 250 650");
  });

  test("只有坐标时点坐标中心；找不到控件时报错且不点击", async () => {
    const adb = new FakeAdb();
    await dev(adb).execute("act.tap", {}, { bounds: [0, 0, 100, 200], nearest: true });
    assert.equal(adb.last(), "shell input tap 50 100");
    const before = adb.calls.length;
    const r = await dev(adb).execute("act.tap", {}, { text: "不存在的按钮" });
    assert.equal(r.ok, false);
    assert.ok(!adb.calls.slice(before).some((c) => c.join(" ").startsWith("shell input tap")));
  });

  test("ASCII 文字：空格转 %s，并按设备 shell 转义", async () => {
    const adb = new FakeAdb();
    await dev(adb).execute("act.input", { text: "it's 50% off" }, null);
    assert.deepEqual(adb.calls.at(-1), ["shell", "input", "text", `'it'\\''s%s50%%%soff'`]);
  });

  test("中文：没有 ADBKeyBoard 时报错；有时用 base64 广播", async () => {
    const adb = new FakeAdb();
    assert.equal((await dev(adb).execute("act.input", { text: "周末去露营" }, null)).ok, false);
    await dev(adb, { unicodeInput: "adbkeyboard" }).execute("act.input", { text: "周末去露营" }, null);
    assert.deepEqual(adb.calls.at(-1), ["shell", "am", "broadcast", "-a", "ADB_INPUT_B64", "--es", "msg", Buffer.from("周末去露营").toString("base64")]);
  });

  test("中文：ADBKeyBoard 不是当前输入法时如实报错，不发广播（真机发现：否则报成功却没输入）", async () => {
    const adb = new FakeAdb();
    adb.ime = "com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME";
    const r = await dev(adb, { unicodeInput: "adbkeyboard" }).execute("act.input", { text: "周末去露营" }, null);
    assert.equal(r.ok, false);
    assert.match(r.error!, /不是 ADBKeyBoard/);
    assert.ok(!adb.calls.some((c) => c.includes("ADB_INPUT_B64")));
    assert.equal(r.gate?.id, "input_method", "报为环境关口，附上让人处理的说明");
    assert.match(r.gate!.what, /ime set com\.android\.adbkeyboard/);
  });

  test("用户同意自动切回：输入法被切走时先切回 ADBKeyBoard 再输入，并写明（真机：HyperOS 会切回上一个输入法）", async () => {
    const adb = new FakeAdb();
    adb.ime = "com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME";
    const r = await dev(adb, { unicodeInput: "adbkeyboard", restoreIme: true }).execute("act.input", { text: "周末去露营" }, null);
    assert.equal(r.ok, true);
    assert.match(r.notes![0]!, /已自动切回 ADBKeyBoard/);
    assert.ok(adb.calls.some((c) => c.join(" ") === "shell ime set com.android.adbkeyboard/.AdbIME"));
    assert.deepEqual(adb.calls.at(-1)!.slice(0, 4), ["shell", "am", "broadcast", "-a"]);
  });

  test("自动切回失败：照旧报告输入法关口，并写明切回失败", async () => {
    const adb = new FakeAdb();
    adb.ime = "com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME";
    adb.imeSetFails = true;
    const r = await dev(adb, { unicodeInput: "adbkeyboard", restoreIme: true }).execute("act.input", { text: "周末去露营" }, null);
    assert.equal(r.ok, false);
    assert.equal(r.gate?.id, "input_method");
    assert.match(r.notes![0]!, /自动切回失败/);
  });

  test("没有同意时不动设备设置", async () => {
    const adb = new FakeAdb();
    adb.ime = "com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME";
    await dev(adb, { unicodeInput: "adbkeyboard" }).execute("act.input", { text: "周末去露营" }, null);
    assert.ok(!adb.calls.some((c) => c.join(" ").startsWith("shell ime set")));
  });

  test("观察结果带上输入法是否就绪，用于自动检测人是否已切好", async () => {
    const adb = new FakeAdb();
    const d = dev(adb, { unicodeInput: "adbkeyboard" });
    assert.deepEqual((await d.observe()).environment, { input_method: true });
    adb.ime = "com.google.android.inputmethod.latin/com.android.inputmethod.latin.LatinIME";
    assert.deepEqual((await d.observe()).environment, { input_method: false });
    assert.equal((await dev(adb).observe()).environment, undefined, "不用 ADBKeyBoard 时不检查");
  });

  test("按键、返回、回到桌面", async () => {
    const adb = new FakeAdb();
    await dev(adb).execute("act.key", { key: "enter" }, null);
    assert.equal(adb.last(), "shell input keyevent 66");
    await dev(adb).execute("act.back", {}, null);
    assert.equal(adb.last(), "shell input keyevent 4");
    assert.equal((await dev(adb).execute("act.key", { key: "BOOM" }, null)).ok, false);
  });

  test("deep link 的 uri 按设备 shell 转义，防止注入", async () => {
    const adb = new FakeAdb();
    await dev(adb).execute("act.deeplink", { uri: "imeituan://www.meituan.com/food?x=1'; reboot; '" }, null);
    const args = adb.calls.at(-1)!;
    assert.equal(args.at(-1), shQuote("imeituan://www.meituan.com/food?x=1'; reboot; '"));
    assert.ok(args.at(-1)!.startsWith("'") && args.at(-1)!.endsWith("'"));
  });

  test("启动 app：清任务栈时先解析启动页", async () => {
    const adb = new FakeAdb();
    await dev(adb).execute("act.launch", { package: "com.sankuai.meituan", clear_task: true }, null);
    assert.equal(adb.last(), "shell am start -W --activity-clear-task -n com.sankuai.meituan/com.meituan.android.MainActivity");
    await dev(adb).execute("act.launch", { package: "com.sankuai.meituan" }, null);
    assert.equal(adb.last(), "shell monkey -p com.sankuai.meituan -c android.intent.category.LAUNCHER 1");
  });

  test("包名不合法时拒绝执行", async () => {
    const adb = new FakeAdb();
    const before = adb.calls.length;
    const r = await dev(adb).execute("act.force_stop", { package: "com.x; rm -rf /" }, null);
    assert.equal(r.ok, false);
    assert.equal(adb.calls.length, before);
    assert.throws(() => assertPackage("../etc"));
  });

  test("不支持主机原语和未知动作", async () => {
    const adb = new FakeAdb();
    assert.equal((await dev(adb).execute("host.feishu.push", {}, null)).ok, false);
    assert.equal((await dev(adb).execute("act.teleport", {}, null)).ok, false);
  });
});

describe("真机探路发现的定位情况", () => {
  const xml = `<?xml version='1.0' ?><hierarchy rotation="0">
<node text="" resource-id="" class="android.widget.FrameLayout" package="com.sankuai.meituan" content-desc="外卖" clickable="true" focused="false" password="false" bounds="[24,424][302,720]">
<node text="外卖" resource-id="" class="android.widget.TextView" package="com.sankuai.meituan" content-desc="" clickable="false" focused="false" password="false" bounds="[60,600][260,680]" />
</node>
<node text="" resource-id="" class="android.widget.LinearLayout" package="com.sankuai.meituan" content-desc="" clickable="true" focused="false" password="false" bounds="[302,424][580,720]">
<node text="团购" resource-id="" class="android.widget.TextView" package="com.sankuai.meituan" content-desc="" clickable="false" focused="false" password="false" bounds="[340,600][540,680]" />
</node></hierarchy>`;
  const nodes = parseUiTree(xml);

  test("文字放在可点击容器的 content-desc 里：按文字也能找到容器", () => {
    assert.deepEqual(locate(nodes, { text: "外卖" })?.bounds, [24, 424, 302, 720]);
  });

  test("文字在不可点击的子控件里：改点最近的可点击祖先", () => {
    assert.deepEqual(locate(nodes, { text: "团购" })?.bounds, [302, 424, 580, 720]);
  });

  test("解析出父子关系", () => {
    assert.equal(nodes[1]!.parent, 0);
    assert.equal(nodes[0]!.parent, -1);
  });
});

describe("清空输入框：报成功不等于真的清掉", () => {
  test("组合键报成功却没选中：自动改用逐字删除，并真的清掉", async () => {
    const adb = new ScriptedAdb();
    const dev = new AdbDevice(adb, { sleep: noSleep });
    adb.xml = tree(["露营"], { composer: "旧搜索词", focused: true });
    // 真机形状：组合键 + 删除执行成功，但框里的内容一点没变；移到末尾逐个删除才生效
    adb.onBackspace = () => {
      adb.xml = tree(["露营"], { composer: "", focused: true });
    };
    const r = await dev.execute("act.clear_input", {}, null);
    assert.equal(r.ok, true);
    assert.ok(r.notes?.some((n) => /逐字删除/.test(n)), `应说明改用了逐字删除：${r.notes ?? "无说明"}`);
    assert.equal((await dev.observe()).composerText, "");
  });

  test("输入框本来就是空的：不按键、不读回，直接返回", async () => {
    const adb = new FakeAdb();
    const dev = new AdbDevice(adb, { sleep: noSleep });
    adb.xml = tree([], { composer: "", focused: true });
    const r = await dev.execute("act.clear_input", {}, null);
    assert.equal(r.ok, true);
    assert.ok(!adb.calls.some((c) => c.join(" ").startsWith("shell input keyevent") || c.join(" ").startsWith("shell input keycombination")), "空框不该发按键");
  });

  test("框里只剩已知占位提示：跳过清空（真机上这是最常见的情形）", async () => {
    const adb = new FakeAdb();
    const dev = new AdbDevice(adb, { sleep: noSleep });
    // 先做一次真正的清空，把提示文字记下来
    adb.xml = tree([], { composer: "草稿", focused: true });
    await dev.execute("act.clear_input", {}, null);
    adb.xml = tree([], { composer: "说点什么...", focused: true });
    await dev.observe();
    const callsBefore = adb.calls.length;
    const r = await dev.execute("act.clear_input", {}, null);
    assert.equal(r.ok, true);
    assert.ok(!adb.calls.slice(callsBefore).some((c) => c.join(" ").startsWith("shell input keyevent")), "已知是占位提示就不该再按键");
    assert.ok(r.notes?.some((n) => /占位/.test(n)));
  });

  test("第一次发现组合键无效：记住这个输入框，第二次直接逐字删除，少一次读屏", async () => {
    const adb = new ScriptedAdb();
    const dev = new AdbDevice(adb, { sleep: noSleep });
    adb.xml = tree([], { composer: "旧词", focused: true });
    adb.onBackspace = () => {
      adb.xml = tree([], { composer: "", focused: true });
    };
    const dumps = () => adb.calls.filter((c) => c[0] === "shell" && c[1] === "uiautomator").length;
    const dumps0 = dumps();
    const first = await dev.execute("act.clear_input", {}, null);
    assert.equal(first.ok, true);
    const firstDumps = dumps() - dumps0;
    assert.ok(first.notes?.some((n) => /逐字删除/.test(n)));

    // 同一个输入框再来一次：组合键直接跳过
    adb.xml = tree([], { composer: "又一个旧词", focused: true });
    const dumps1 = dumps();
    const second = await dev.execute("act.clear_input", {}, null);
    assert.equal(second.ok, true);
    const secondDumps = dumps() - dumps1;
    assert.equal(secondDumps, firstDumps - 1, `第二次应少一次读屏（第一次 ${firstDumps} 次，第二次 ${secondDumps} 次）`);
    assert.ok(!adb.calls.slice(-8).some((c) => c.join(" ") === "shell input keycombination 113 29"), "记住了就不再试组合键");
  });

  test("清不掉的是我们自己输入过的文字：明确报失败，不当占位提示", async () => {
    const adb = new FakeAdb();
    // 中文输入要走 ADBKeyBoard；默认配置不含这项，先显式打开，否则输入根本没发生
    const dev = new AdbDevice(adb, { sleep: noSleep, unicodeInput: "adbkeyboard" });
    adb.xml = tree([], { composer: "", focused: true });
    const typed = await dev.execute("act.input", { text: "城市骑行" }, null);
    assert.equal(typed.ok, true, `前提：输入要成功（${typed.error ?? ""}）`);
    // 输入成功；之后框里还是「城市骑行」，两种方式都改不动
    adb.xml = tree([], { composer: "城市骑行", focused: true });
    const r = await dev.execute("act.clear_input", {}, null);
    assert.equal(r.ok, false, "自己输入过的内容清不掉，是执行失败，不是占位提示");
    assert.match(String(r.error), /城市骑行/);
  });

  test("判别命中且清空成功：留下「识别为真实内容」的说明", async () => {
    const adb = new ScriptedAdb();
    const dev = new AdbDevice(adb, { sleep: noSleep, unicodeInput: "adbkeyboard" });
    adb.xml = tree([], { composer: "", focused: true });
    await dev.execute("act.input", { text: "露营装备" }, null);
    adb.xml = tree([], { composer: "露营装备", focused: true });
    adb.onBackspace = () => {
      adb.xml = tree([], { composer: "", focused: true });
    };
    const r = await dev.execute("act.clear_input", {}, null);
    assert.equal(r.ok, true);
    assert.ok(r.notes?.some((n) => /识别为真实内容/.test(n)), `应留下判别说明：${r.notes ?? "无"}`);
  });

  test("同样文字出现在页面其他地方（历史搜索词）：按真实内容处理，清不掉就报失败", async () => {
    const adb = new FakeAdb();
    const dev = new AdbDevice(adb, { sleep: noSleep });
    // 搜索页：输入框里是「果木炭」，下面的历史记录里也有同一个词
    adb.xml = tree(["果木炭", "露营装备"], { composer: "果木炭", focused: true });
    const r = await dev.execute("act.clear_input", {}, null);
    assert.equal(r.ok, false, "页面别处也显示这段文字，说明是真实历史词");
    assert.match(String(r.error), /果木炭/);
  });

  test("两种方式都改不动：按占位提示处理，但留下说明", async () => {
    const adb = new FakeAdb();
    const dev = new AdbDevice(adb, { sleep: noSleep });
    adb.xml = tree([], { composer: "婴儿蒸糕辅食做法", focused: true });
    const r = await dev.execute("act.clear_input", {}, null);
    assert.equal(r.ok, true, "改不动多半是占位提示，不算失败");
    assert.ok(r.notes?.some((n) => /占位提示/.test(n)), `应说明按占位提示处理：${r.notes ?? "无说明"}`);
    assert.equal((await dev.observe()).composerShowsHint, true);
  });
});

describe("输入框提示文字", () => {
  const HINT = "说点什么...";

  test("确实删掉了内容后仍显示的文字记为提示文字，之后按空处理，并从可见文字中去掉", async () => {
    const adb = new FakeAdb();
    const dev = new AdbDevice(adb, { sleep: noSleep });
    adb.xml = tree(["露营"], { composer: "草稿内容", focused: true });

    const before = await dev.observe();
    assert.equal(before.composerText, "草稿内容");
    assert.equal(before.composerShowsHint, false);

    const r = await dev.execute("act.clear_input", {}, null);
    adb.xml = tree(["露营"], { composer: HINT, focused: true });
    assert.equal(r.ok, true);
    assert.ok(hasInOrder(adb.calls, ["shell input keycombination 113 29", "shell input keyevent 67"]), "应先全选再删除");

    const empty = await dev.observe();
    assert.equal(empty.composerText, "");
    assert.equal(empty.composerShowsHint, true);
    assert.ok(!empty.texts.includes(HINT));

    adb.xml = tree(["露营"], { composer: "周末去吗", focused: true });
    const typed = await dev.observe();
    assert.equal(typed.composerText, "周末去吗");
    assert.equal(typed.composerShowsHint, false);

    adb.xml = tree(["露营"], { composer: HINT, focused: true });
    assert.equal((await dev.observe()).composerText, "", "以后再看到同样的提示文字仍按空处理");
  });

  test("清空前后文字相同：全选删除成功后仍在，按提示文字处理（真机：推荐词清空不掉，曾导致卡死）", async () => {
    const adb = new FakeAdb();
    const dev = new AdbDevice(adb, { sleep: noSleep });
    adb.xml = tree([], { composer: "婴儿蒸糕辅食做法", focused: true });
    await dev.execute("act.clear_input", {}, null);
    const o = await dev.observe();
    assert.equal(o.composerShowsHint, true);
    assert.equal(o.composerText, "");
    adb.xml = tree([], { composer: "婴儿蒸糕辅食做法徒步", focused: true });
    assert.equal((await dev.observe()).composerText, "婴儿蒸糕辅食做法徒步", "误判时，后续输入的内容照常显示");
  });

  test("同一个输入框的占位提示会轮换：每次清空后记下的都算提示文字", async () => {
    const adb = new FakeAdb();
    const dev = new AdbDevice(adb, { sleep: noSleep });
    for (const [typed, hint] of [["abc", "婴儿蒸糕辅食做法"], ["露营", "崔玉涛七月宝宝辅食表"]] as const) {
      adb.xml = tree([], { composer: typed, focused: true });
      await dev.execute("act.clear_input", {}, null);
      adb.xml = tree([], { composer: hint, focused: true });
      await dev.observe();
    }
    for (const hint of ["婴儿蒸糕辅食做法", "崔玉涛七月宝宝辅食表"]) {
      adb.xml = tree([], { composer: hint, focused: true });
      assert.equal((await dev.observe()).composerText, "", hint);
    }
  });

  test("不支持组合键时，改为移到末尾后逐个删除", async () => {
    const adb = new FakeAdb();
    adb.comboFails = true;
    adb.xml = tree([], { composer: "abc", focused: true });
    const r = await new AdbDevice(adb, { sleep: noSleep }).execute("act.clear_input", {}, null);
    assert.equal(r.ok, true);
    assert.ok(hasInOrder(adb.calls, ["shell input keyevent 123", "shell input keyevent 67 67 67 67 67"]), "应移到末尾后逐个删除");
  });

  test("没有获得焦点的输入框时报错", async () => {
    const adb = new FakeAdb();
    adb.xml = tree([], { composer: "", focused: false });
    assert.equal((await new AdbDevice(adb, { sleep: noSleep }).execute("act.clear_input", {}, null)).ok, false);
  });

  test("清空后真的空了（没有提示文字）：不记录任何提示文字", async () => {
    const adb = new FakeAdb();
    const dev = new AdbDevice(adb, { sleep: noSleep });
    adb.xml = tree([], { composer: "旧内容", focused: true });
    await dev.execute("act.clear_input", {}, null);
    adb.xml = tree([], { composer: "", focused: true });
    assert.equal((await dev.observe()).composerShowsHint, false);
    adb.xml = tree([], { composer: "旧内容", focused: true });
    assert.equal((await dev.observe()).composerText, "旧内容");
  });
});

describe("给规划方看的屏幕元素", () => {
  const xml = `<?xml version="1.0"?><hierarchy rotation="0">
<node index="0" text="" resource-id="" class="android.widget.FrameLayout" package="p" content-desc="" clickable="false" focused="false" password="false" bounds="[0,0][1080,2400]">
<node index="0" text="" resource-id="" class="android.widget.LinearLayout" package="p" content-desc="" clickable="true" focused="false" password="false" bounds="[0,100][540,200]">
<node index="0" text="美食" resource-id="" class="android.widget.TextView" package="p" content-desc="" clickable="false" focused="false" password="false" bounds="[10,110][100,190]" />
</node>
<node index="1" text="secret" resource-id="" class="android.widget.EditText" package="p" content-desc="" clickable="true" focused="true" password="true" bounds="[0,300][1080,400]" />
<node index="2" text="" resource-id="" class="android.view.View" package="p" content-desc="" clickable="false" focused="false" password="false" bounds="[0,500][1080,600]" />
<node index="3" text="零面积" resource-id="" class="android.widget.TextView" package="p" content-desc="" clickable="false" focused="false" password="false" bounds="[0,0][0,0]" />
</node></hierarchy>`;
  const nodes = parseUiTree(xml);

  test("可点击容器用子控件文字；密码不收集；无用控件与零面积控件不要", () => {
    const els = screenElements(nodes);
    assert.deepEqual(
      els.map((e) => [e.text, e.clickable, e.editable, e.labelFromChildren ?? false]),
      [
        ["美食", true, false, true],
        ["美食", false, false, false],
        ["", true, true, false],
      ],
    );
    assert.deepEqual(screenSize(nodes), { width: 1080, height: 2400 });
  });
});

describe("从控件树整理列表条目（数列表交给代码）", () => {
  const n = (attrs: string, inner = "") => `<node ${attrs} clickable="false" bounds="[0,0][0,0]"${inner ? `>${inner}</node>` : " />"}`;
  const t = (text: string, b: string, click = false) => `<node text="${text}" class="android.widget.TextView" clickable="${click}" bounds="${b}" />`;
  const row = (title: string, y: number, extra = "") =>
    `<node class="android.widget.FrameLayout" clickable="false" bounds="[48,${y}][1392,${y + 140}]"><node class="android.view.ViewGroup" clickable="false" bounds="[48,${y}][1392,${y + 140}]">${t(title, `[96,${y + 40}][1200,${y + 90}]`)}<node class="android.widget.Switch" clickable="true" bounds="[1200,${y + 40}][1344,${y + 100}]" />${extra}</node></node>`;
  const page = (rows: string) =>
    `<?xml version='1.0' ?><hierarchy rotation="0"><node class="android.widget.FrameLayout" clickable="false" bounds="[0,0][1440,2560]">${t("通用设置", "[600,80][840,200]")}<node class="android.widget.ScrollView" scrollable="true" clickable="false" bounds="[0,222][1440,2560]"><node class="android.widget.LinearLayout" clickable="false" bounds="[0,222][1440,2560]">${rows}</node></node></node></hierarchy>`;
  void n;

  test("带开关的行按行整理，说明文字归到所在行；分组标题单独列出；页面标题取列表外的文字", () => {
    const xml = page(`<node class="android.widget.LinearLayout" clickable="false" bounds="[0,222][1440,800]">${t("显示", "[96,222][1440,263]")}${row("字体大小", 300)}${row("深色模式", 450)}</node><node class="android.widget.LinearLayout" clickable="false" bounds="[0,800][1440,1400]">${t("功能", "[96,800][1440,840]")}${row("自动刷新", 880, t("开启后自动刷新", "[96,990][1344,1030]"))}${row("浏览记录", 1030)}</node>`);
    const r = listItems(parseUiTree(xml));
    assert.deepEqual(r.items.map((x) => x.texts), [["字体大小"], ["深色模式"], ["自动刷新", "开启后自动刷新"], ["浏览记录"]]);
    assert.deepEqual(r.headers, ["显示", "功能"]);
    assert.equal(r.page, "通用设置");
    assert.equal(r.reliable, true);
  });

  test("同一水平线上并排的“条目”：结构被拍平，不可靠（美团 React Native 地址页）", () => {
    const flat = page(`${t("美奂大厦", "[38,223][300,261]")}<node class="android.widget.FrameLayout" clickable="false" bounds="[38,268][130,298]">${t("雷先生", "[38,268][130,298]")}</node><node class="android.widget.FrameLayout" clickable="false" bounds="[145,268][276,298]">${t("183****4274", "[145,268][276,298]")}</node><node class="android.widget.FrameLayout" clickable="false" bounds="[38,346][300,384]">${t("璟泰大厦", "[38,346][300,384]")}</node>`);
    assert.equal(listItems(parseUiTree(flat)).reliable, false);
  });

  test("一个“条目”里竖着叠了 3 行以上可点的东西：把分组当成了一行，不可靠（小红书隐私设置）", () => {
    const sub = (y: number, s: string) => `<node class="android.view.ViewGroup" clickable="true" bounds="[0,${y}][1440,${y + 100}]">${t(s, `[96,${y}][800,${y + 100}]`)}</node>`;
    const group = (y: number, h: string, a: string, b: string, c: string) => `<node class="android.view.ViewGroup" clickable="false" bounds="[0,${y}][1440,${y + 400}]">${t(h, `[96,${y}][800,${y + 50}]`)}<node class="android.view.ViewGroup" clickable="false" bounds="[0,${y + 60}][1440,${y + 400}]">${sub(y + 60, a)}${sub(y + 170, b)}${sub(y + 280, c)}</node></node>`;
    // 分组比组内的行还多时，“兄弟最多”的那层是分组，整组会被当成一行
    const xml = page(group(222, "关系", "找到我的方式", "不让他看", "黑名单") + group(700, "互动", "谁可以私信我", "谁可以评论", "谁可以@我") + group(1180, "内容", "在线状态", "关注列表", "我的收藏") + group(1660, "更多", "系统权限", "第三方数据", "个性化"));
    const r = listItems(parseUiTree(xml));
    assert.equal(r.items.length, 4, "整组被当成一行");
    assert.equal(listItems(parseUiTree(xml)).reliable, false);
  });
});

describe("控件状态交给模型（真机：开关看不出状态，模型反复点）", () => {
  const xml = `<?xml version='1.0' ?><hierarchy rotation="0"><node class="android.widget.FrameLayout" bounds="[0,0][1440,2560]">
<node class="android.widget.Switch" text="" content-desc="" checkable="true" checked="true" enabled="true" clickable="true" bounds="[1200,1066][1344,1138]" />
<node class="android.widget.Switch" text="" content-desc="" checkable="true" checked="false" enabled="true" clickable="true" bounds="[1200,1200][1344,1270]" />
<node class="android.widget.TextView" text="保存" checkable="false" checked="false" enabled="false" clickable="true" bounds="[1299,119][1395,174]" />
<node class="android.widget.TextView" text="专辑" selected="true" enabled="true" clickable="true" bounds="[10,200][200,260]" />
</node></hierarchy>`;
  test("开关的开/关、禁用、选中都带上", () => {
    const els = screenElements(parseUiTree(xml));
    const sw = els.filter((e) => e.checked !== undefined);
    assert.deepEqual(sw.map((e) => e.checked), [true, false]);
    const save = els.find((e) => e.text === "保存")!;
    assert.equal(save.enabled, false);
    assert.equal(els.find((e) => e.text === "专辑")!.selected, true);
  });
});
