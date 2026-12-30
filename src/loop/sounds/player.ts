import { preferences, type Cue, type Preferences } from "./catalog";

const storageKey = "loop.sounds.v1";
function read() {
  try { return preferences(localStorage.getItem(storageKey)); }
  catch { return preferences(); }
}
let prefs = read();
export const current = () => prefs;

let context: AudioContext | undefined;
let master: GainNode | undefined;
let playing: AudioBufferSourceNode | undefined;
let interruptPreview: (() => void) | undefined;
let revision = 0;
const audio = new Map<Cue, Promise<AudioBuffer>>();

// Only allocate an output after a gesture or a notification. The host keeps the main
// webview alive in the tray. Never replay old notifications when a suspended tab wakes.
function output() {
  if (!context || context.state === "closed") {
    context = new AudioContext();
    master = context.createGain();
    master.gain.value = prefs.volume / 100;
    master.connect(context.destination);
  }
  return context;
}

export function unlock() {
  if (!prefs.enabled || !prefs.volume) return;
  try {
    const ctx = output();
    if (ctx.state !== "running") void ctx.resume().catch(() => {});
  } catch { /* Audio can be unavailable on a headless machine. */ }
}

export function stopAudio() {
  revision++;
  playing?.stop();
  playing = undefined;
}

export function watchPreview(cancel?: () => void) {
  interruptPreview = cancel;
}

export function savePreferences(next: Preferences) {
  prefs = next;
  if (!next.enabled || !next.volume) stopAudio();
  if (master) master.gain.value = next.volume / 100;
  try { localStorage.setItem(storageKey, JSON.stringify(next)); return true; }
  catch { return false; }
}

async function buffer(ctx: AudioContext, cue: Cue) {
  const response = await fetch("/sounds/" + cue + ".wav");
  if (!response.ok) throw new Error("Missing cue");
  return ctx.decodeAudioData(await response.arrayBuffer());
}

/** A single output for previews and alerts. A slow decode cannot replace a newer alert. */
export async function play(cue: Cue, scale = 1, preview = false): Promise<boolean> {
  if ((!preview && !prefs.enabled) || !prefs.volume) return false;
  if (!preview) interruptPreview?.();
  const request = ++revision;
  try {
    const ctx = output();
    if (ctx.state !== "running") {
      await Promise.race([ctx.resume(), new Promise(resolve => setTimeout(resolve, 500))]);
      if (context?.state !== "running") return false;
    }
    if (!audio.has(cue)) audio.set(cue, buffer(ctx, cue).catch(error => {
      audio.delete(cue);
      throw error;
    }));
    const decoded = await audio.get(cue)!;
    if (request !== revision) return false;
    playing?.stop();
    const source = ctx.createBufferSource();
    const level = ctx.createGain();
    level.gain.value = scale;
    source.buffer = decoded;
    source.connect(level).connect(master!);
    playing = source;
    source.onended = () => { level.disconnect(); if (playing === source) playing = undefined; };
    source.start();
    return true;
  } catch { return false; }
}
