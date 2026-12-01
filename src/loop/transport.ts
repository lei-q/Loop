/**
 * The one seam between the UI and the host (the engine that does the work).
 *
 * Desktop: the host is this process, reached through Tauri `invoke` / `listen`.
 * Phone (doc/MOBILE.md): the host is the user's computer, reached through the relay with an
 * end-to-end encrypted channel. The UI never imports `@tauri-apps/api` directly; it goes through
 * `invoke` / `listen` below, so swapping the transport changes nothing in the pages.
 */
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";

/** An event from the host. Same shape Tauri gives, so existing handlers keep working. */
export interface HostEvent<T> { payload: T }
export type Unlisten = () => void;

export interface Transport {
  /** Run a host command (`loop_*`) and return its result. */
  call<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  /** Subscribe to a host event (`loop://changed` …). Resolves once the subscription is live. */
  listen<T>(event: string, handler: (ev: HostEvent<T>) => void): Promise<Unlisten>;
}

/** Desktop: the engine lives in this process. */
export const tauriTransport: Transport = {
  call: (cmd, args) => tauriInvoke(cmd, args),
  listen: (event, handler) => tauriListen(event, handler),
};

let current: Transport = tauriTransport;

/** Replace the transport (the phone app does this at startup, before anything renders). */
export function setTransport(t: Transport) { current = t; }
export function getTransport(): Transport { return current; }

export function invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return current.call<T>(cmd, args);
}

export function listen<T>(event: string, handler: (ev: HostEvent<T>) => void): Promise<Unlisten> {
  return current.listen<T>(event, handler);
}
