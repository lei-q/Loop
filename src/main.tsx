import React from "react";
import ReactDOM from "react-dom/client";
import { isTauri } from "@tauri-apps/api/core";
import App from "./App";

function NotInTauri() {
  return (
    <div style={{ height: "100vh", display: "grid", placeItems: "center", textAlign: "center", lineHeight: 1.8 }}>
      <div>
        <h2>请在 Echo Hand 应用窗口中使用</h2>
        <p style={{ color: "#8b92a1" }}>
          当前页面是在普通浏览器中打开的（localhost:1420 只是开发服务器），
          <br />
          无法访问 adb 和设备。运行 <code>pnpm tauri dev</code> 后会自动弹出应用窗口。
        </p>
      </div>
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>{isTauri() ? <App /> : <NotInTauri />}</React.StrictMode>,
);
