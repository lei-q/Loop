import React from "react";
import ReactDOM from "react-dom/client";
import { isTauri } from "@tauri-apps/api/core";
import { setTransport } from "../loop/transport";
import { remoteTransport } from "./remote";
import MobileApp from "./MobileApp";
import "../loop/tokens.css";
import "./mobile.css";

async function start() {
  // In a plain browser (`pnpm dev`, open /mobile.html?mock) the sample data stands in for the computer,
  // so the screens can be built and checked without a phone or a computer to talk to.
  const mock = !isTauri() && import.meta.env.DEV && location.search.includes("mock");
  if (mock) (await import("../loop/mock")).installMock();
  else setTransport(remoteTransport);
  const dark = window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
  document.documentElement.className = `loop ${dark}`;
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>{isTauri() || mock ? <MobileApp /> : <p className="m-plain">请在 Loop 手机 App 里打开；开发时用 /mobile.html?mock 预览。</p>}</React.StrictMode>,
  );
}
start();
