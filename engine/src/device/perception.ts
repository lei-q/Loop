/**
 * 感知：从原始帧（控件树、截图、前台信息）整理出 Observation。
 *
 * 为什么单独一块：契约 §2.1 里 `device.observe` 交给引擎的是**原始帧**，解析必须在引擎这一侧做；
 * 而本地直连设备时（`AdbDevice`）走的也是同一套解析。两套解析各写一份就会漂：提示文字、
 * 输入框定位这些规则都是被真机反复纠正过的，不能有两份。
 *
 * 唯一跨调用保留的状态是「提示文字」：清空输入框之前在框里看到的内容，之后若还显示，就是占位提示。
 */

import type { Observation } from "../execution/loop.ts";
import { commentPanel, findPopup } from "./popups.ts";
import { rankedScreen } from "./ranked-screen.ts";
import { isCaptureScreen } from "../shared/screen-privacy.ts";
import { fingerprint, focusedInput, listItems, parseUiTreeSafe, screenElements, screenSize, skeletonSketch, visibleTexts, type UiNode } from "./ui-tree.ts";

/** 一次观察拿到的原始材料；宿主侧由 RPC 送回，本地由 adb 直接抓。 */
export interface RawFrame {
  treeXml: string | null;
  /** 前台包名；宿主没拿到时留空，由控件树推断。 */
  pkg: string;
  activity: string | null;
  png: Uint8Array | null;
  /** 屏幕尺寸；控件树里没有时用这个兜底。 */
  screen: { width: number; height: number } | null;
  /** 设备环境条件是否满足（如输入法），宿主侧能判断时提供。 */
  environment?: Record<string, boolean> | null;
}

export function inputKeyOf(pkg: string, n: UiNode): string {
  return `${pkg}|${n.resourceId || `${n.className}@${n.bounds?.join(",") ?? ""}`}`;
}

/** 微信聊天与全局搜索可能共用前台。先检查完整树，再裁剪规划器的元素列表。 */
function wechatPage(activity: string | null, nodes: UiNode[], screen: RawFrame["screen"]):
  Pick<Observation, "inputRole" | "excludePageFeatures"> {
  const excluded = { excludePageFeatures: true };
  if (!screen || nodes.some(n => n.password)) return excluded;
  const { width, height } = screen;
  const visible = (n: UiNode) => {
    if (n.packageName !== "com.tencent.mm" || !n.bounds || n.enabled === false) return false;
    const [left, top, right, bottom] = n.bounds;
    return left >= 0 && top >= 0 && right > left && bottom > top && right <= width && bottom <= height;
  };
  const fields = nodes.filter(n => n.className.endsWith("EditText"));
  const labels = new Set(nodes.filter(n => visible(n) && !n.className.endsWith("EditText"))
    .flatMap(n => [n.text.trim(), n.contentDesc.trim()]));
  const chat = activity?.endsWith(".ChattingUI") ||
    ["发送", "切换到按住说话", "切换到键盘", "按住 说话", "按住说话", "表情"].some(t => labels.has(t));
  if (!fields.length) return chat ? excluded : {};
  const field = fields[0]!;
  if (fields.length !== 1 || !visible(field)) return excluded;
  const [, top, , bottom] = field.bounds!;
  if (chat && top >= height * 0.45) return { ...excluded, inputRole: "chat" };
  if (!chat && bottom <= height * 0.25 && labels.has("取消") &&
      ["搜索指定内容", "联系人", "群聊", "聊天记录", "搜一搜"].some(t => labels.has(t))) return { inputRole: "search" };
  return excluded;
}

export class Perception {
  private readonly hints = new Map<string, Set<string>>();
  private pendingHint: { key: string; textBefore: string } | null = null;

  /** 这段文字是不是这个输入框已知的占位提示（真机上提示文字删不掉，清空等于白做）。 */
  isHint(pkg: string, node: UiNode, text: string): boolean {
    return this.hints.get(inputKeyOf(pkg, node))?.has(text) ?? false;
  }

  /** 清空输入框成功后调用：之后仍显示的文字按提示文字处理。 */
  noteCleared(pkg: string, node: UiNode): void {
    this.pendingHint = { key: inputKeyOf(pkg, node), textBefore: node.text };
  }

  observe(raw: RawFrame): Observation {
    const nodes = raw.treeXml ? parseUiTreeSafe(raw.treeXml) : [];
    const pkg = raw.pkg || nodes[0]?.packageName || "";
    const activity = raw.activity;
    const texts = visibleTexts(nodes);
    // 隐私判断保持保守：即使控件被裁切，取景提示也仍须触发保护。
    const privacyTexts = nodes.flatMap(n => [n.password ? "" : n.text, n.contentDesc]);
    if (isCaptureScreen({ package: pkg, activity, texts: privacyTexts })) {
      this.pendingHint = null;
      return { package: pkg, activity, captureBlocked: true, fingerprint: null, texts: [], inputFocused: false, composerText: null, pageKind: null };
    }
    const panel = commentPanel(nodes, pkg);
    if (panel) panel.list.scrollable = true;
    const input = focusedInput(nodes);
    const key = input ? inputKeyOf(pkg, input) : null;
    if (key !== null && this.pendingHint && key === this.pendingHint.key) {
      // 全选删除执行成功后仍显示的文字，按提示文字记录，包括清空前后文字相同的情况
      // （真机：小红书搜索框的推荐词清空后不变，不记录会让规划方反复清空直到卡死）。
      // 万一清空其实没生效、把真实内容当成了提示文字，结果也是安全的：
      // 之后输入的文字会接在后面，新内容不在提示集合里，照常显示；提交前核对读到空串，与确认内容不符，会被拦下。
      if (input!.text.trim() !== "") {
        // 同一个输入框的占位提示可能轮换（真机：小红书搜索框），所以记成集合
        const set = this.hints.get(key) ?? new Set<string>();
        set.add(input!.text);
        this.hints.set(key, set);
      }
      this.pendingHint = null;
    }
    const screen = raw.screen ?? screenSize(nodes);
    const showsHint = !!input && input.text !== "" && key !== null && (this.hints.get(key)?.has(input.text) ?? false);
    const shown = showsHint ? nodes.map((n) => (n === input ? { ...n, text: "" } : n)) : nodes;
    const page = pkg === "com.tencent.mm" ? wechatPage(activity, shown, screen) : {};
    const environment = raw.environment ?? null;
    // 弹窗：系统权限框任何时候都可以点；广告/更新提示只探测、不急着点（循环在一步没做成之后才用）。
    const popup = nodes.length > 0 ? findPopup(nodes, pkg, { generic: false }) : null;
    const popupDismiss = nodes.length > 0 && popup === null ? findPopup(nodes, pkg) : null;
    return {
      package: pkg,
      activity,
      fingerprint: nodes.length > 0 ? fingerprint(pkg, activity, nodes) : null,
      ...(nodes.length > 0 ? { sketch: skeletonSketch(nodes) } : {}),
      texts: showsHint ? visibleTexts(shown) : texts,
      inputFocused: input !== null,
      composerText: input && !input.password ? (showsHint ? "" : input.text) : null,
      composerShowsHint: showsHint,
      pageKind: page.inputRole === "chat" ? "chat" : null,
      ...page,
      elements: screenElements(shown),
      ...(nodes.length > 0 ? { list: listItems(shown) } : {}),
      ...(screen ? { rankedScreen: rankedScreen(shown, pkg, screen.width) } : {}),
      ...(environment ? { environment } : {}),
      ...(screen ? { screen } : {}),
      // 读不出控件树但有截图：只有这一屏按截图处理，禁止元素类动作（契约 §2.1）。
      ...(nodes.length === 0 && raw.png !== null ? { screenOnly: true } : {}),
      ...(popup ? { popup } : {}),
      ...(popupDismiss ? { popupDismiss } : {}),
      raw: { treeXml: raw.treeXml, png: raw.png },
    };
  }
}
