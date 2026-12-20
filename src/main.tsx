import React from "react";
import ReactDOM from "react-dom/client";
import { isTauri } from "@tauri-apps/api/core";
import LoopApp from "./loop/LoopApp";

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
  if (location.search.includes("visual-lab") || location.search.includes("visual-final")) {
    const { default: FinalConcept } = await import("./concept/FinalConcept");
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(<FinalConcept />);
    return;
  }
  // Dev only: `/?mock` renders the UI with sample data in a plain browser.
  const mock = !isTauri() && import.meta.env.DEV && location.search.includes("mock");
  if (mock) (await import("./loop/mock")).installMock();
  const App = dev ? (await import("./DevApp")).default : LoopApp;
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>{isTauri() || mock ? <App /> : <NotInTauri />}</React.StrictMode>,
  );
}
start();
