import { loop, PhoneView } from "../api";
import type { Ctx } from "../LoopApp";
import { Dropdown } from "./Dropdown";

const Q: [string, string, string][] = [["hd", "高清", "画面最清楚"], ["sd", "标清", "省一些流量"], ["smooth", "流畅", "网络慢、卡顿时选这个"]];

async function setQ(ctx: Pick<Ctx, "toast" | "refresh">, phone: PhoneView, k: string) {
  if (k === (phone.quality ?? "hd")) return;
  const l = Q.find((q) => q[0] === k)?.[1] ?? k;
  try { await loop.setQuality(phone.id, k); ctx.refresh(); ctx.toast(`${phone.name} 投屏改为${l}`); }
  catch (e) { ctx.toast(String(e), true); }
}

/** The same choice folded into one capsule (画中画 header): shows the current one, opens the three. */
export function QualityPill({ ctx, phone }: { ctx: Pick<Ctx, "toast" | "refresh">; phone: PhoneView }) {
  return (
    <span title="投屏清晰度：网络慢时选流畅">
      <Dropdown size="sm" className="pill" value={phone.quality ?? "hd"} onChange={(k) => setQ(ctx, phone, k)}
        items={Q.map(([value, label, note]) => ({ value, label, note }))} />
    </span>
  );
}

/** 投屏清晰度 for one phone (default 高清). Changing it restarts that phone's mirror. */
export function QualityPicker({ ctx, phone, small }: { ctx: Pick<Ctx, "toast" | "refresh">; phone: PhoneView; small?: boolean }) {
  const cur = phone.quality ?? "hd";
  return (
    <div className={`seg ${small ? "seg-sm" : ""}`} title="投屏清晰度：网络慢时选流畅">
      {Q.map(([k, l]) => (
        <button key={k} className={cur === k ? "on" : ""} onClick={() => setQ(ctx, phone, k)}>{l}</button>
      ))}
    </div>
  );
}
