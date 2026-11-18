import { loop, PhoneView } from "../api";
import type { Ctx } from "../LoopApp";

const Q: [string, string][] = [["hd", "高清"], ["sd", "标清"], ["smooth", "流畅"]];

/** 投屏清晰度 for one phone (default 高清). Changing it restarts that phone's mirror. */
export function QualityPicker({ ctx, phone, small }: { ctx: Ctx; phone: PhoneView; small?: boolean }) {
  const cur = phone.quality ?? "hd";
  return (
    <div className={`seg ${small ? "seg-sm" : ""}`} title="投屏清晰度：网络慢时选流畅">
      {Q.map(([k, l]) => (
        <button key={k} className={cur === k ? "on" : ""} onClick={async () => {
          if (k === cur) return;
          try { await loop.setQuality(phone.id, k); ctx.refresh(); ctx.toast(`${phone.name} 投屏改为${l}`); }
          catch (e) { ctx.toast(String(e), true); }
        }}>{l}</button>
      ))}
    </div>
  );
}
