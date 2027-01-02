import { useCallback, useEffect, useState } from "react";
import { loop, onChanged, dateTimeLabel, type MobileStatus, type PairOffer, type PairPending, type PairedDevice, type RelayConfig } from "../../api";
import { SectionHead } from "../../ui/kit";
import type { Ctx } from "../../LoopApp";
import { UserError } from "../../ui/developerMode";

const when = (t: number) => dateTimeLabel(t);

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
  const [rc, setRc] = useState<RelayConfig | null>(null);
  const [form, setForm] = useState({ url: "", token: "", account: "" });
  const [reveal, setReveal] = useState(false);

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
  const loadRelay = useCallback(() => loop.relayConfig().then((c) => { setRc(c); setForm({ url: c.url, token: c.token, account: c.account }); }).catch(() => {}), []);
  useEffect(() => { loadRelay(); }, [loadRelay]);
  const dirty = !!rc && (form.url !== rc.url || form.token !== rc.token || form.account !== rc.account);
  const saveRelay = async () => {
    if (rc && form.account.trim() !== rc.account && !confirm("改了账号后，已经配对的手机要重新配对。继续？")) return;
    try { await loop.relaySave(form.url, form.token, form.account); ctx.toast("已保存，正在连接中继"); loadRelay(); refresh(); }
    catch (e) { ctx.toast(String(e), true); }
  };
  const reset = async () => {
    if (!confirm("换新口令会同时换一个新账号，已经配对的手机全部移除，要重新扫码配对。继续？\n（如果你的中继要求一个共享口令，请直接把那个口令填进去，不要用这个按钮。）")) return;
    try { await loop.relayReset(); setReveal(true); ctx.toast("已换新口令和账号，手机要重新配对"); loadRelay(); refresh(); }
    catch (e) { ctx.toast(String(e), true); }
  };

  const start = async () => { try { setOffer(await loop.pairStart()); } catch (e) { ctx.toast(String(e), true); } };
  const answer = async (p: PairPending, yes: boolean, filesOnly=false) => {
    try { await loop.pairAnswer(p.from, yes,filesOnly); if (yes) { setOffer(null); ctx.toast(`已配对 · ${p.name}`); } refresh(); }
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
            <span className={st.online ? "up status-mark" : "dim status-mark"}><span className={`pd ${st.online ? "ok" : "rest"}`} />{st.online ? "已连上中继" : "没连上中继，正在重试"}</span>
            <span className={st.keepAwake.on ? "up status-mark" : "dim status-mark"}><span className={`pd ${st.keepAwake.on ? "ok" : "rest"}`} />{st.keepAwake.on ? "防睡眠已开启" : st.keepAwake.error ? <>防睡眠失败：<UserError error={st.keepAwake.error} /></> : st.devices === 0 ? "防睡眠没开（还没有配对的手机）" : "防睡眠没开"}</span>
          </div>
          <div className="src">有手机配对后，Loop 会阻止这台电脑自动睡眠，手机才连得上它；屏幕仍会照常熄灭。笔记本合上盖子还是会睡眠：要让手机一直连得上，请保持开盖（或接电源和外接显示器）。电脑掉线、而且很快有任务要跑时，中继会提醒你。</div>
        </div>
      )}
      {off && <div className="card set-card"><div className="dim" style={{ fontSize: "var(--text-sm)", lineHeight: 1.7 }}>{off}</div></div>}
      {pending.map((p) => (
        <div className="card set-card" key={p.from} role="alert">
          <h4 className="h4">「{p.name}」想和这台电脑配对</h4>
          <div className="dim" style={{ fontSize: "var(--text-sm)", lineHeight: 1.7, marginBottom: 10 }}>它扫了你屏幕上的二维码。选择「仅收发文件」后，手机无法查看对话或接管设备。</div>
          <div className="row2"><button className="btn pri" onClick={() => answer(p,true,true)}>仅收发文件</button><button className="btn" onClick={()=>answer(p,true)}>允许完整访问</button><button className="btn" onClick={() => answer(p, false)}>拒绝</button></div>
        </div>
      ))}
      <div className="card set-card">
        <h4 className="h4">中继</h4>
        <div className="dim" style={{ fontSize: "var(--text-sm)", lineHeight: 1.7, marginBottom: 10 }}>手机经中继找到这台电脑。账号和口令由这台电脑自己生成，中继第一次见到就记住，不用在中继上配置，手机也不用填。只有自建的、要求共享口令的中继才需要把那个口令填在这里，并在手机配对页填同一个。</div>
        {rc?.fromEnv && <div className="dim" style={{ fontSize: "var(--text-sm)", lineHeight: 1.7, marginBottom: 10 }}>当前值来自环境变量 LOOP_RELAY_*，优先于这里：要改请改环境变量并重启 Loop。</div>}
        <div className="row2" style={{ marginBottom: 8 }}>
          <span style={{ width: 56 }}>地址</span>
          <input style={{ flex: 1 }} value={form.url} disabled={rc?.fromEnv} placeholder="wss://relay.example.com:7878" onChange={(e) => setForm({ ...form, url: e.target.value })} aria-label="中继地址" />
        </div>
        <div className="row2" style={{ marginBottom: 8 }}>
          <span style={{ width: 56 }}>账号</span>
          <input style={{ flex: 1 }} value={form.account} disabled={rc?.fromEnv} onChange={(e) => setForm({ ...form, account: e.target.value })} aria-label="中继账号" />
        </div>
        <div className="row2" style={{ marginBottom: 8 }}>
          <span style={{ width: 56 }}>口令</span>
          <input style={{ flex: 1 }} type={reveal ? "text" : "password"} value={form.token} disabled={rc?.fromEnv} onChange={(e) => setForm({ ...form, token: e.target.value })} aria-label="中继口令" />
          <button className="btn" onClick={() => setReveal(!reveal)}>{reveal ? "隐藏" : "显示"}</button>
          <button className="btn" onClick={() => navigator.clipboard?.writeText(form.token).then(() => ctx.toast("已复制口令"), () => ctx.toast("复制失败，请手动选中", true))} disabled={!form.token}>复制</button>
        </div>
        <div className="row2">
          <button className="btn pri" onClick={saveRelay} disabled={!dirty || rc?.fromEnv}>保存并连接</button>
          <button className="btn" onClick={reset} disabled={rc?.fromEnv}>换新口令</button>
        </div>
      </div>
      <div className="card set-card">
        <h4 className="h4">配对新手机</h4>
        {offer ? (
          <>
            <div className="rc-qr" style={{ width: 300, height: 300 }} dangerouslySetInnerHTML={{ __html: offer.svg }} />
            <div className="dim" style={{ fontSize: "var(--text-sm)", lineHeight: 1.7, margin: "8px 0" }}>用手机上的 Loop 扫这个码。只能用一次，5 分钟内有效；别人拍到也没用，因为还要你在这里点「允许」。</div>
            <div className="row2" style={{ marginBottom: 8 }}>
              <input readOnly value={offer.link} onFocus={(e) => e.currentTarget.select()} style={{ flex: 1, fontSize: "var(--text-xs)" }} aria-label="配对链接" />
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
        {devices.length === 0 && <div className="dim" style={{ fontSize: "var(--text-sm)" }}>还没有。</div>}
        {devices.map((d) => (
          <div className="row2" key={d.id} style={{ justifyContent: "space-between", padding: "6px 0" }}>
            <span>{d.name} · {d.filesOnly?"仅文件":"完整访问"}<span className="dim" style={{ marginLeft: 8, fontSize: 12 }}>配对于 {when(d.pairedAt)}</span></span>
            <button className="btn" onClick={() => revoke(d)}>移除</button>
          </div>
        ))}
      </div>
    </>
  );
}
