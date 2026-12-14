/**
 * 只读探路（方案 12.1 第 0 步）：对当前前台页面做一次观察，报告控件树是否可读、resource-id 覆盖率与页面指纹。
 * 只执行 uiautomator dump、dumpsys、可选的 screencap，不做任何点击或输入。
 *
 * 用法：node scripts/probe.ts <设备序列号> [--screenshot]
 */
import { ExecAdbRunner } from "../src/device/adb.ts";
import { AdbDevice } from "../src/device/adb-device.ts";
import { parseUiTree } from "../src/device/ui-tree.ts";

const serial = process.argv[2];
if (!serial) {
  console.error("用法：node scripts/probe.ts <设备序列号> [--screenshot]");
  process.exit(2);
}
const device = new AdbDevice(new ExecAdbRunner(serial), { screenshots: process.argv.includes("--screenshot") });
const obs = await device.observe();
const nodes = obs.raw?.treeXml ? parseUiTree(obs.raw.treeXml) : [];
const withId = nodes.filter((n) => n.resourceId !== "").length;
const clickable = nodes.filter((n) => n.clickable);
const clickableWithLabel = clickable.filter((n) => n.resourceId || n.text.trim() || n.contentDesc.trim()).length;
const webviews = nodes.filter((n) => /WebView/.test(n.className)).length;
console.log(
  JSON.stringify(
    {
      package: obs.package,
      activity: obs.activity,
      fingerprint: obs.fingerprint,
      treeReadable: nodes.length > 0,
      nodes: nodes.length,
      resourceIdCoverage: nodes.length ? Number((withId / nodes.length).toFixed(2)) : 0,
      clickable: clickable.length,
      clickableWithStableLabel: clickableWithLabel,
      webviews,
      screenshotBytes: obs.raw?.png?.byteLength ?? null,
      sampleTexts: obs.texts.slice(0, 15),
    },
    null,
    2,
  ),
);
