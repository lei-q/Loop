// UI_SPEC §26. Pick the frame before creating a webview, including hidden windows.
// macOS can overlay its traffic lights without a separate title or title bar.
export const nativeLights = navigator.platform.startsWith("Mac");
export const frameless = { decorations: false } as const;
export const documentFrame = nativeLights
  ? { decorations: true, titleBarStyle: "overlay", hiddenTitle: true } as const
  : frameless;
