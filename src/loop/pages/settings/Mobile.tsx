import { useCallback, useEffect, useState } from "react";
import { loop, onChanged, type MobileStatus, type PairOffer, type PairPending, type PairedDevice } from "../../api";
import { SectionHead } from "../../ui/kit";
import type { Ctx } from "../../LoopApp";

const when = (t: number) => new Date(t).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

/**
 * 手机 App: pair the Loop app on a phone with this computer. A QR code (one use, five minutes) holds
 * this computer's key; the phone scans it, shows up here with its name, and only your「允许」
 * remembers it. Everything between the two is encrypted end to end: the relay cannot read it.
 */
export function Mobile({ ctx }: { ctx: Ctx }) {
  const [offer, setOffer] = useState<PairOffer | null>(null);
  const [pending, setPending] = useState<PairPending[]>([]);
  const [devices, setDevices] = useState<PairedDevice[]>([]);
  const [off, setOff] = useState<string | null>(null);
  const [st, setSt] = useState<MobileStatus | null>(null);

  const refresh = useCallback(() => {
    loop.mobileStatus().then(setSt).catch(() => {});
    Promise.all([loop.pairPending(), loop.pairedDevices()])
      .then(([p, d]) => { setPending(p); setDevices(d); setOff(null); })
      .catch((e) => setOff(String(e)));
  }, []);
  useEffect(() => { refresh(); return onChanged(refresh, 3000); }, [refresh]);
  // The code ran out: take the picture down.
  useEffect(() => {
    if (!offer) return;
    const t = setTimeout(() => setOffer(null), Math.max(0, offer.expiresAt - Date.now()));
    return () => clearTimeout(t);
  }, [offer]);

  const start = async () => { try { setOffer(await loop.pairStart()); } catch (e) { ctx.toast(String(e), true); } };
  const answer = async (p: PairPending, yes: boolean) => {
    try { await loop.pairAnswer(p.from, yes); if (yes) { setOffer(null); ctx.toast(`已配对 · ${p.name}`); } refresh(); }
    catch (e) { ctx.toast(String(e), true); }
  };
  const revoke = async (d: PairedDevice) => {
    if (!confirm(`移除「${d.name}」？它将不能再连接这台电脑，它正在接管的手机会还给 Loop。`)) return;
    try { await loop.pairRevoke(d.id); refresh(); } catch (e) { ctx.toast(String(e), true); }
  };

  return (
    <>
      <SectionHead title="手机 App" sub="在手机上看对话、处理「需要你」、接管设备。手机和这台电脑之间的内容端到端加密" />
      {st?.configured && (
        <div className="card set-card">
          <div className="row2" style={{ gap: 18, flexWrap: "wrap" }}>
            <span className={st.online ? "up" : "dim"}>{st.online ? "● 已连上中继" : "○ 没连上中继，正在重试"}</span>
            <span className={st.keepAwake.on ? "up" : "dim"}>{st.keepAwake.on ? "● 防睡眠已开启" : st.keepAwake.error ? `○ 防睡眠失败：${st.keepAwake.error}` : st.devices === 0 ? "○ 防睡眠没开（还没有配对的手机）" : "○ 防睡眠没开"}</span>
          </div>
          <div className="src">有手机配对后，Loop 会阻止这台电脑自动睡眠，手机才连得上它；屏幕仍会照常熄灭。笔记本合上盖子还是会睡眠：要让手机一直连得上，请保持开盖（或接电源和外接显示器）。电脑掉线、而且很快有任务要跑时，中继会提醒你。</div>
        </div>
      )}
      {off && <div className="card set-card"><div className="dim" style={{ fontSize: 12.5, lineHeight: 1.7 }}>{off}</div></div>}
      {pending.map((p) => (
        <div className="card set-card" key={p.from} role="alert">
          <h4 className="h4">「{p.name}」想和这台电脑配对</h4>
          <div className="dim" style={{ fontSize: 12.5, lineHeight: 1.7, marginBottom: 10 }}>它扫了你屏幕上的二维码。只有你点「允许」，这部手机才会被记住。不是你的手机就点「拒绝」。</div>
          <div className="row2"><button className="btn pri" onClick={() => answer(p, true)}>允许</button><button className="btn" onClick={() => answer(p, false)}>拒绝</button></div>
        </div>
      ))}
      <div className="card set-card">
        <h4 className="h4">配对新手机</h4>
        {offer ? (
          <>
            <div className="rc-qr" style={{ width: 300, height: 300 }} dangerouslySetInnerHTML={{ __html: offer.svg }} />
            <div className="dim" style={{ fontSize: 12.5, lineHeight: 1.7, margin: "8px 0" }}>用手机上的 Loop 扫这个码。只能用一次，5 分钟内有效；别人拍到也没用，因为还要你在这里点「允许」。</div>
            <div className="row2" style={{ marginBottom: 8 }}>
              <input readOnly value={offer.link} onFocus={(e) => e.currentTarget.select()} style={{ flex: 1, fontSize: 11.5 }} aria-label="配对链接" />
              <button className="btn" onClick={() => navigator.clipboard?.writeText(offer.link).then(() => ctx.toast("已复制配对链接"), () => ctx.toast("复制失败，请手动选中", true))}>复制链接</button>
            </div>
            <div className="dim" style={{ fontSize: 12, lineHeight: 1.6, marginBottom: 8 }}>没有手机时可以用命令行手机：<code>loop-phone pair '链接' --token …</code>（见 doc/MOBILE.md）。</div>
            <button className="btn" onClick={async () => { await loop.pairCancel().catch(() => {}); setOffer(null); }}>取消</button>
          </>
        ) : (
          <button className="btn pri" onClick={start}>显示二维码</button>
        )}
      </div>
      <div className="card set-card">
        <h4 className="h4">已配对的手机</h4>
        {devices.length === 0 && <div className="dim" style={{ fontSize: 12.5 }}>还没有。</div>}
        {devices.map((d) => (
          <div className="row2" key={d.id} style={{ justifyContent: "space-between", padding: "6px 0" }}>
            <span>{d.name}<span className="dim" style={{ marginLeft: 8, fontSize: 12 }}>配对于 {when(d.pairedAt)}</span></span>
            <button className="btn" onClick={() => revoke(d)}>移除</button>
          </div>
        ))}
      </div>
    </>
  );
}
