/**
 * Which phones are already shown big on the current page (账号 · 概况, 手机 · 设备). Clicking a
 * dock thumbnail of such a phone flashes that frame instead of opening a second mirror.
 */
const stages = new Map<string, HTMLElement>();

export function registerStage(phoneId: string, el: HTMLElement): () => void {
  stages.set(phoneId, el);
  return () => {
    if (stages.get(phoneId) === el) stages.delete(phoneId);
  };
}

/** Flash the on-page mirror of this phone; false if it is not on the page. */
export function flashStage(phoneId: string): boolean {
  const el = stages.get(phoneId);
  if (!el || !el.isConnected) return false;
  el.scrollIntoView({ block: "nearest", behavior: "smooth" });
  el.classList.remove("flash");
  void el.offsetWidth; // restart the animation
  el.classList.add("flash");
  return true;
}
