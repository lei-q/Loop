/** 只用本地前台信息识别相机/扫码。切页时 Activity 会先变，树可能仍是搜索页。 */
export function isCaptureScreen(page: { package: string; activity: string | null; texts?: readonly string[]; captureBlocked?: boolean }): boolean {
  if (page.captureBlocked) return true;
  const activity = page.activity ?? "";
  if (/(?:^|[./])(?:camera\d*|googlecamera|opencamera)(?:$|\.)/i.test(page.package)) return true;
  if (/(?:^|[./])(?:scan|scanner|qrcode|camera|capture)(?:\.|$)/i.test(activity)) return true;
  if (/(?:scan(?:new|ner|code|qr)?|qrcode|barcode|camera\d*|capture)(?:[a-z0-9_$]*activity|ui)$/i.test(activity)) return true;
  // 单个“扫一扫”入口或搜索词不足以说明正在取景。
  const texts = page.texts ?? [];
  const has = (pattern: RegExp) => texts.some((s) => pattern.test(s.trim()));
  return (has(/^(扫一扫|扫码|扫描二维码|扫描条码)$/) && has(/^(打开手电筒|关闭手电筒|轻触照亮|拍照识别|拍照|将二维码放入框内.*)$/)) ||
    (has(/^(拍照|快门|拍摄按钮)$/) && has(/^(切换摄像头|切换相机|翻转镜头|切换前后摄像头)$/));
}
