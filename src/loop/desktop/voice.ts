import { useEffect, useRef, useState } from "react";
import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { utterance } from "./model";

type Recognition = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: (event: { results: ArrayLike<{ isFinal: boolean; [index: number]: { transcript: string } }> }) => void;
  onerror: (event: { error: string }) => void;
  onspeechstart: () => void;
  onspeechend: () => void;
  onend: () => void;
  start: () => void;
  abort: () => void;
};
type SpeechWindow = Window & {
  SpeechRecognition?: new () => Recognition;
  webkitSpeechRecognition?: new () => Recognition;
};

function listenOnce(
  id: string,
  signal: AbortSignal,
  interim: (s: string) => void,
  volume: (level: number) => void,
  started: () => void,
  ended: () => void,
): Promise<{ text: string; complete: boolean }> {
  if (isTauri() && /Win/.test(navigator.platform)) {
    const stop = () => void invoke("desktop_stop_listening", { id }).catch(() => {});
    signal.addEventListener("abort", stop, { once: true });
    const level = new Channel<number>();
    level.onmessage = (value) => {
      if (signal.aborted) return;
      volume(value / 100);
      if (value >= 10) { started(); ended(); }
    };
    return invoke<string>("desktop_listen", { id, level })
      .then(text => ({ text, complete: true }))
      .finally(() => signal.removeEventListener("abort", stop));
  }
  const web = window as SpeechWindow;
  const Recognizer = web.SpeechRecognition ?? web.webkitSpeechRecognition;
  if (!Recognizer) return Promise.reject(Error("当前系统没有可用的听写服务，请在输入框中使用系统听写"));
  return new Promise((resolve, reject) => {
    const recognizer = new Recognizer();
    recognizer.lang = "zh-CN";
    recognizer.interimResults = true;
    recognizer.continuous = false;
    const abort = () => recognizer.abort();
    signal.addEventListener("abort", abort, { once: true });
    let result = { text: "", complete: false };
    recognizer.onspeechstart = () => {
      if (signal.aborted) return;
      // A new speech segment invalidates the previous apparent terminator
      // even if the recognizer stops before sending the amended transcript.
      result.complete = false;
      started();
    };
    recognizer.onspeechend = ended;
    recognizer.onresult = (event) => {
      if (signal.aborted) return;
      const parts = Array.from(event.results);
      result = { text: parts.map(r => r[0].transcript).join(""), complete: parts.every(r => r.isFinal) };
      interim(result.text);
    };
    recognizer.onerror = ({ error }) => {
      if (error === "no-speech" || signal.aborted) resolve({ text: "", complete: false });
      else reject(Error(error === "not-allowed" ? "未获得麦克风权限，请检查系统设置" : "听写失败 · " + error));
    };
    recognizer.onend = () => {
      signal.removeEventListener("abort", abort);
      resolve(result);
    };
    recognizer.start();
  });
}

export interface SpeechTiming { speechEndMs?: number; recognizedMs: number }

export function useDictation(receive: (text: string, send: boolean, timing: SpeechTiming) => void, notify: (s: string) => void, prepare: () => void) {
  const [listening, setListening] = useState(false);
  const [handsFree, setHandsFree] = useState(false);
  const [level, setLevel] = useState(0);
  const [interim, setInterim] = useState("");
  const session = useRef<AbortController | null>(null);
  const handlers = useRef({ receive, notify, prepare });
  handlers.current = { receive, notify, prepare };
  const stop = () => {
    session.current?.abort();
    session.current = null;
    setListening(false);
    setHandsFree(false);
    setLevel(0);
    setInterim("");
  };
  useEffect(() => {
    const end = () => session.current?.abort();
    window.addEventListener("pagehide", end);
    return () => {
      end();
      window.removeEventListener("pagehide", end);
    };
  }, []);
  const toggle = async (continuous = false) => {
    if (session.current) {
      stop();
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    session.current = controller;
    setHandsFree(continuous);
    setListening(true);
    try {
      do {
        let speechEndMs: number | undefined;
        let prepared = false;
        const prepareOnce = () => {
          if (!continuous || prepared || signal.aborted) return;
          prepared = true;
          handlers.current.prepare();
        };
        const result = await listenOnce(crypto.randomUUID(), signal, text => {
          if (text) prepareOnce();
          setInterim(text);
        }, setLevel, () => {
          // A recognizer may resume the same sentence after a short pause.
          speechEndMs = undefined;
          prepareOnce();
        }, () => { speechEndMs = Date.now(); });
        if (signal.aborted) break;
        setLevel(0);
        setInterim("");
        const command = utterance(result.text, continuous);
        if (result.complete && command.type === "stop") break;
        if ((command.type === "draft" || command.type === "send") && command.text) {
          handlers.current.receive(command.text, result.complete && command.type === "send", { speechEndMs, recognizedMs: Date.now() });
        }
        if (!continuous && !result.text) handlers.current.notify("没有听清，请再试一次");
        if (continuous) await new Promise((done) => setTimeout(done, result.text ? 60 : 350));
      } while (continuous && !signal.aborted);
    } catch (e) {
      if (!signal.aborted) handlers.current.notify(String(e));
    } finally {
      if (session.current === controller) stop();
    }
  };
  return { listening, handsFree, interim, level, toggle, stop };
}
