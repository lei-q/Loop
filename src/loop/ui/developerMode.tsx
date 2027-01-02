import { useEffect, useState } from "react";
import { userFacingError } from "./userFacing";

export const DEVELOPER_MODE_KEY = "loop-developer-mode";
const CHANGE_EVENT = "loop-developer-mode-change";

export function isDeveloperMode() {
  return localStorage.getItem(DEVELOPER_MODE_KEY) === "on";
}

export function setDeveloperMode(enabled: boolean) {
  localStorage.setItem(DEVELOPER_MODE_KEY, enabled ? "on" : "off");
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

export function useDeveloperMode() {
  const [enabled, setEnabled] = useState(isDeveloperMode);
  useEffect(() => {
    const refresh = () => setEnabled(isDeveloperMode());
    window.addEventListener(CHANGE_EVENT, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener(CHANGE_EVENT, refresh);
      window.removeEventListener("storage", refresh);
    };
  }, []);
  return enabled;
}

/** Raw execution details are useful during support work and confusing in the normal product flow. */
export function DeveloperDetails({ error, label = "查看技术信息" }: { error: unknown; label?: string }) {
  const enabled = useDeveloperMode();
  if (!enabled || error == null || String(error).trim() === "") return null;
  return (
    <details>
      <summary>{label}</summary>
      <code>{String(error)}</code>
    </details>
  );
}

/** Keep backend and process errors readable while retaining the raw value for developer mode. */
export function UserError({ error, prefix = "" }: { error: unknown; prefix?: string }) {
  if (error == null || String(error).trim() === "") return null;
  return <>{prefix}{userFacingError(error)} <DeveloperDetails error={error} /></>;
}
