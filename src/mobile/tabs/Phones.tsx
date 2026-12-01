import { useCallback, useEffect, useState } from "react";
import { loop, type PhoneView, type TakeoverHolder } from "../../loop/api";
import type { MCtx } from "../MobileApp";
import { words } from "../Toast";
import { Live } from "../LiveScreen";

/** 手机: the phones Loop runs, and who has taken each over. One screen holds a phone at a time. */
export function Phones({ ctx }: { ctx: MCtx }) {
  const [phones, setPhones] = useState<PhoneView[] | null>(null);
  const [holders, setHolders] = useState<TakeoverHolder[]>([]);
  const [watching, setWatching] = useState<string | null>(null);
  const load = useCallback(() => {
    Promise.all([loop.phones(), loop.takeoverHolders()]).then(([p, h]) => { setPhones(p); setHolders(h); }).catch((e) => ctx.toast(words(e), true));
  }, [ctx]);
  useEffect(() => { load(); }, [ctx.tick]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!phones) return <div className="m-center dim">…</div>;

  // After a refusal too: it usually means the view was stale (someone else holds the phone now).
  const run = async (fn: () => Promise<unknown>) => { try { await fn(); } catch (e) { ctx.toast(words(e), true); } load(); };
  return (
    <div className="m-page">
      <h3 className="m-h">手机</h3>
      {phones.length === 0 && <div className="m-card dim">还没有手机</div>}
      {phones.map((p) => {
        const h = holders.find((x) => x.phoneId === p.id);
        const mine = !!h && h.client.id === ctx.selfId;
        return (
          <div key={p.id} className="m-card">
            <div className="m-title">{p.name}<span className="m-note dim"> · {p.region === "cn" ? "国内" : "海外"}</span></div>
            <div className="m-note dim">{p.running ? `正在${p.running}` : p.next ? `下一件：${p.next}` : "空闲"}{p.needsYou ? ` · ${p.needsYou} 件等你` : ""}</div>
            {h && <div className="m-note warn">{mine ? "你正在接管" : `「${h.client.name}」正在接管`}</div>}
            <div className="m-acts">
              {!h && <button className="m-btn pri" disabled={ctx.offline} onClick={() => run(() => loop.takeover(p.id, true))}>接管</button>}
              {mine && <button className="m-btn" disabled={ctx.offline} onClick={() => run(() => loop.takeover(p.id, false))}>交还给 Loop</button>}
              {h && !mine && <button className="m-btn" disabled={ctx.offline} onClick={() => run(() => loop.takeoverSteal(p.id))}>抢回</button>}
              <button className="m-btn" disabled={ctx.offline} onClick={() => setWatching(p.id)}>看画面</button>
            </div>
          </div>
        );
      })}
      {watching && (() => {
        const p = phones.find((x) => x.id === watching);
        const h = holders.find((x) => x.phoneId === watching);
        return p ? <Live phoneId={p.id} name={p.name} control={!!h && h.client.id === ctx.selfId} onClose={() => setWatching(null)} /> : null;
      })()}
      <p className="m-note dim">接管后 Loop 不会碰这部手机。「看画面」要过一次指纹或面容确认；先接管，才能在画面上点按。</p>
    </div>
  );
}
