import { useEffect, useRef, useState } from "react";
import "@vmaos/webrtc-sdk/styles.css";
import { loop } from "../api";

type Sdk = import("@vmaos/webrtc-sdk").WebRtcSdk;

/**
 * Live screen of a vmaos cloud phone over WebRTC (their SDK). The ticket is signed by the Rust
 * side and used once; on failure / disconnect a new ticket is fetched and the SDK rebuilt.
 * `interactive` = the user has taken over: touches and keyboard go to the phone. Otherwise the
 * view is a picture only, so watching never interferes with Loop.
 */
export function CloudScreen({ code, interactive = false, thumb = false }: { code: string; interactive?: boolean; thumb?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"connecting" | "live" | "off">("connecting");
  const [msg, setMsg] = useState<string>();
  const [gen, setGen] = useState(0);
  useEffect(() => {
    let sdk: Sdk | null = null;
    let dead = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const again = (m?: string) => {
      if (dead) return;
      setState("off");
      setMsg(m);
      retry = setTimeout(() => setGen((g) => g + 1), 5000);
    };
    (async () => {
      setState("connecting");
      try {
        const [{ WebRtcSdk }, t] = await Promise.all([import("@vmaos/webrtc-sdk"), loop.cloudTicket(code)]);
        if (dead || !box.current) return;
        box.current.innerHTML = "";
        const mount = document.createElement("div");
        mount.style.cssText = "width:100%;height:100%";
        box.current.appendChild(mount);
        sdk = new WebRtcSdk({
          mountedElement: mount,
          connectConfig: {
            signalServerUrl: t.signalServerUrl,
            roomId: t.roomId,
            token: t.token,
            hostTurn: t.turnServerUris ?? [],
            spareTurn: [],
            signAgain: false,
            enableLogger: false,
          },
          enabledIMEKeyboard: interactive,
          disabled: !interactive,
          remoteViewBackgroundColor: "#000",
        });
        sdk.on(WebRtcSdk.EVENTS.CONNECTED, () => !dead && setState("live"));
        sdk.on(WebRtcSdk.EVENTS.LOADED_SUCCESS, () => !dead && setState("live"));
        sdk.on(WebRtcSdk.EVENTS.ERROR, (e: any) => again(e?.message ?? String(e?.code ?? "连接出错")));
        sdk.on(WebRtcSdk.EVENTS.STOP_CONNECT, () => again("连接已断开"));
        sdk.on(WebRtcSdk.EVENTS.LOADED_FAILURE, () => again("画面加载失败"));
        sdk.init();
        if (!thumb) sdk.disableAudio();
      } catch (e) {
        again(String(e));
      }
    })();
    return () => {
      dead = true;
      clearTimeout(retry);
      try { sdk?.destroy(); } catch { /* already gone */ }
    };
  }, [code, interactive, gen]);
  return (
    <>
      <div ref={box} className="cloud-screen" style={{ position: "absolute", inset: 0, pointerEvents: interactive ? "auto" : "none" }} />
      {state !== "live" && (
        <div className="scr-st" title={msg}>
          <span>{state === "connecting" ? "连接云机…" : "云机离线"}</span>
          {!thumb && msg && <small>{msg.slice(0, 60)}</small>}
          {state === "off" && <button className="btn sm" onClick={() => setGen((g) => g + 1)}>{thumb ? "↻" : "重连"}</button>}
        </div>
      )}
    </>
  );
}
