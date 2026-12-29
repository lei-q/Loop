import React from "react";
import ReactDOM from "react-dom/client";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import LoopApp from "./loop/LoopApp";
import { surfaceFailed } from "./loop/desktop/bridge";
import { CanvasWindow } from "./loop/desktop/CanvasPanel";
import { PhoneWindow } from "./loop/ui/PhoneWindow";
import { LoginBar } from "./loop/ui/WindowControls";
import { RecordingOverlay } from "./RecordingOverlay";

// The old multi-device wall stays as a developer page (设置 → 开发者). Loaded only when used:
// its stylesheet has generic class names (.msg, .card…) that would restyle Loop's pages.
const dev = localStorage.getItem("loop-dev") === "1";

function NotInTauri() {
  return (
    <div style={{ height: "100vh", display: "grid", placeItems: "center", textAlign: "center", lineHeight: 1.8 }}>
      <div>
        <h2>请在 Loop 应用窗口中使用</h2>
        <p style={{ color: "#8b92a1" }}>
          当前页面是在普通浏览器中打开的（localhost:1420 只是开发服务器），
          <br />
          无法访问 adb 和设备。运行 <code>pnpm tauri dev</code> 后会自动弹出应用窗口。
        </p>
      </div>
    </div>
  );
}

async function start() {
  if (isTauri() && getCurrentWindow().label === "login") {
    ReactDOM.createRoot(document.getElementById("root")!).render(<LoginBar />);
    return;
  }
  if (isTauri() && /^reader-\d+$/.test(getCurrentWindow().label)) {
    const { CreativeWindow } = await import("./loop/CreativeWindow");
    ReactDOM.createRoot(document.getElementById("root")!).render(<CreativeWindow />);
    return;
  }
  if (isTauri() && getCurrentWindow().label.startsWith("canvas-")) {
    ReactDOM.createRoot(document.getElementById("root")!, { onUncaughtError: surfaceFailed }).render(<CanvasWindow />);
    return;
  }
  if (isTauri() && getCurrentWindow().label.startsWith("phone-pip-")) {
    ReactDOM.createRoot(document.getElementById("root")!, { onUncaughtError: surfaceFailed }).render(<PhoneWindow />);
    return;
  }
  if (isTauri() && (getCurrentWindow().label === "recording-region-overlay" || location.search.includes("recording-overlay"))) {
    ReactDOM.createRoot(document.getElementById("root")!).render(<RecordingOverlay />);
    return;
  }
  if (location.search.includes("visual-lab") || location.search.includes("visual-final")) {
    const { default: FinalConcept } = await import("./concept/FinalConcept");
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(<FinalConcept />);
    return;
  }
  // Dev only: `/?mock` renders the UI with sample data in a plain browser.
  const mock = !isTauri() && import.meta.env.DEV && location.search.includes("mock");
  if (mock) (await import("./loop/mock")).installMock();
  if (isTauri() && !dev) {
    const { connectDrafts, refreshDrafts } = await import("../spaces/broadcast/storage");
    try {
      await connectDrafts({
        read: revision => invoke("loop_broadcast_drafts", { revision }),
        write: (revision, body) => invoke("loop_save_broadcast_drafts", { revision, body }),
      });
      const refresh = () => { void refreshDrafts().catch(error => console.warn("草稿刷新失败", error)); };
      window.addEventListener("focus", refresh);
      import.meta.hot?.dispose(() => window.removeEventListener("focus", refresh));
    } catch (error) { console.error("分发草稿加载失败", error); }
  }
  const App = dev ? (await import("./DevApp")).default : LoopApp;
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>{isTauri() || mock ? <App /> : <NotInTauri />}</React.StrictMode>,
  );
}
start();
