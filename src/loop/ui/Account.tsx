import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { listen } from "@tauri-apps/api/event";
import { openUrl } from "@tauri-apps/plugin-opener";
import { AccountState, credits, loop, Order, PAY_CHANNEL, PRIVACY_URL, TERMS_URL } from "../api";
import type { Ctx } from "../LoopApp";
import { Sheet } from "./Sheet";

/**
 * Loop 账号: one store for the whole app (title bar, 账单与用量, 模型设置), refreshed by
 * `loop://account`. Login, register and recharge all happen in Loop's own sheets; the account
 * center's page only appears (in an app window) when it asks for something the form can't do.
 */
let acct: AccountState | null = null;
const subs = new Set<() => void>();
let started = false;
const changed = () => subs.forEach((f) => f());

export function refreshAccount() {
  return loop.me().then((s) => { acct = s; changed(); return s; }).catch(() => null);
}

function start() {
  if (started) return;
  started = true;
  refreshAccount();
  listen<AccountState>("loop://account", (e) => { acct = e.payload; changed(); }).catch(() => {});
}

export function useAccount(): AccountState | null {
  start();
  return useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => acct);
}

const PW_RULE = "10 位以上，同时有大写字母、小写字母、数字和符号";
const pwOk = (p: string) => p.length >= 10 && /[a-z]/.test(p) && /[A-Z]/.test(p) && /\d/.test(p) && /[^A-Za-z0-9]/.test(p);

/**
 * 同意《服务条款》与《隐私政策》: has to be ticked before registering (before the code is even
 * sent) and before logging in; the links open the platform's texts in the browser.
 */
function Consent({ checked, onChange, version }: { checked: boolean; onChange: (v: boolean) => void; version?: string }) {
  const link = (url: string, label: string) => <a onClick={(e) => { e.preventDefault(); openUrl(url).catch(() => {}); }}>{label}</a>;
  return (
    <label className={`acct-consent ${checked ? "" : "todo"}`}>
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
      <span>我已阅读并同意{link(TERMS_URL, "《服务条款》")}与{link(PRIVACY_URL, "《隐私政策》")}，勾选后才能继续{version ? <span className="dim">（{version} 版）</span> : null}</span>
    </label>
  );
}

/** Seconds left on a resend cooldown. */
function useCountdown(): [number, (s: number) => void] {
  const [left, setLeft] = useState(0);
  useEffect(() => {
    if (left <= 0) return;
    const t = setTimeout(() => setLeft(left - 1), 1000);
    return () => clearTimeout(t);
  }, [left]);
  return [left, setLeft];
}

/** 登录 / 注册 / 找回密码. */
export function AccountSheet({ ctx, initial = "login", onClose }: { ctx: Ctx; initial?: "login" | "register" | "forgot"; onClose: () => void }) {
  const [tab, setTab] = useState(initial);
  const [id, setId] = useState("");
  const [pw, setPw] = useState("");
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [challenge, setChallenge] = useState<string | null>(null);
  const [masked, setMasked] = useState("");
  const [agree, setAgree] = useState(false);
  const [marketing, setMarketing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [waitWindow, setWaitWindow] = useState(false);
  const [left, setLeft] = useCountdown();
  const [docs, setDocs] = useState<{ termsVersion: string; privacyVersion: string } | null>(null);
  const a = useAccount();
  useEffect(() => { if (!docs) loop.accountDocuments().then(setDocs).catch(() => {}); }, [tab]);
  // Logged in (here or in the login window): done.
  useEffect(() => { if (a?.loggedIn) { ctx.toast(`已登录 Loop 账号 ${a.displayName || a.username}`); onClose(); } }, [a?.loggedIn]);
  useEffect(() => {
    const un = listen<string>("loop://account-error", (e) => { setErr(e.payload); setWaitWindow(false); });
    return () => { un.then((f) => f()).catch(() => {}); };
  }, []);
  const go = (t: typeof tab) => { setTab(t); setErr(null); setChallenge(null); setCode(""); setPw(""); };
  const login = () => run(async () => loggedIn(await loop.login(id, pw, agree)));
  const run = async (f: () => Promise<void>) => {
    setBusy(true); setErr(null);
    try { await f(); } catch (e) { setErr(String(e)); } finally { setBusy(false); }
  };
  const loggedIn = (r: { done?: boolean; window?: boolean }) => {
    if (r.window) setWaitWindow(true);
  };
  const send = (forgot: boolean) => run(async () => {
    const r = forgot ? await loop.forgotStart(id) : await loop.registerStart(id, agree);
    setChallenge(r.challengeId);
    setMasked("maskedIdentifier" in r ? (r as any).maskedIdentifier : id);
    setLeft(r.resendAfterSeconds || 60);
  });
  const isPhone = /^\+?\d{6,}$/.test(id.trim());
  let body: React.ReactNode;
  let foot: React.ReactNode;
  if (waitWindow) {
    body = <p className="acct-p">账号中心需要你多确认一步，已经在 Loop 里打开了登录窗口，在那里完成就好。完成后这里会自动登录。</p>;
    foot = <><span className="sp" /><button className="btn gh" onClick={() => loop.loginWindow(id).catch((e) => setErr(String(e)))}>重新打开窗口</button><button className="btn gh" onClick={onClose}>关闭</button></>;
  } else if (tab === "login") {
    body = (
      <div className="form">
        <label>手机号或邮箱<input autoFocus value={id} onChange={(e) => setId(e.target.value)} placeholder="13800138000 或 name@example.com" autoComplete="username" /></label>
        <label>密码<input type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="current-password"
          onKeyDown={(e) => { if (e.key === "Enter" && id && pw && agree) login(); }} /></label>
        <Consent checked={agree} onChange={setAgree} version={docs?.termsVersion} />
        <div className="acct-links"><a onClick={() => go("forgot")}>忘记密码</a><span className="sp" />还没有账号？<a onClick={() => go("register")}>注册一个</a></div>
      </div>
    );
    foot = <><span className="nt">账号由 Loop 账号中心提供，和 Callfans 旗下其他产品通用</span><span className="sp" /><button className="btn gh" onClick={onClose}>取消</button>
      <button className="btn pri" disabled={busy || !id.trim() || !pw || !agree} onClick={login}>{busy ? "登录中…" : "登录"}</button></>;
  } else {
    const forgot = tab === "forgot";
    body = (
      <div className="form">
        {!forgot && <Consent checked={agree} onChange={setAgree} version={docs?.termsVersion} />}
        <label>手机号或邮箱
          <div className="acct-row">
            <input autoFocus value={id} onChange={(e) => { setId(e.target.value); setChallenge(null); }} placeholder="13800138000 或 name@example.com" />
            <button className="btn sm" disabled={busy || !id.trim() || left > 0 || (!forgot && !agree)} onClick={() => send(forgot)}>{left > 0 ? `${left} 秒后可重发` : challenge ? "重新发送" : "发送验证码"}</button>
          </div>
        </label>
        {challenge && <div className="dim acct-hint">验证码已发到 {masked}，5 分钟内有效</div>}
        <label>验证码<input value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="6 位数字" inputMode="numeric" disabled={!challenge} /></label>
        <label>{forgot ? "新密码" : "密码"}<input type="password" value={pw} onChange={(e) => setPw(e.target.value)} placeholder={PW_RULE} autoComplete="new-password" disabled={!challenge} /></label>
        {pw && !pwOk(pw) && <div className="down acct-hint">{PW_RULE}</div>}
        {!forgot && <label>昵称（可选）<input value={name} onChange={(e) => setName(e.target.value)} maxLength={40} disabled={!challenge} placeholder={isPhone ? `不填就叫「用户${id.trim().slice(-4)}」` : "不填就叫「用户」加手机号后 4 位"} /></label>}
        {!forgot && /[<>"$%&!#?;*~/\\|^=[\]{}()]/.test(name) && <div className="dim acct-hint">昵称里的符号 &lt; &gt; " $ % &amp; ! # ? ; * ~ / \ | ^ = [ ] {"{ }"} ( ) 会被去掉</div>}
        {!forgot && (
          <div className="acct-agree">
            <label><input type="checkbox" checked={marketing} onChange={(e) => setMarketing(e.target.checked)} />接收活动和优惠消息</label>
          </div>
        )}
        <div className="acct-links"><a onClick={() => go("login")}>← 已有账号，去登录</a></div>
      </div>
    );
    const ready = challenge && code.length === 6 && pwOk(pw) && (forgot || agree);
    foot = <><span className="sp" /><button className="btn gh" onClick={onClose}>取消</button>
      <button className="btn pri" disabled={busy || !ready} onClick={() => run(async () => {
        if (forgot) {
          await loop.forgotReset(challenge!, id, code, pw);
          ctx.toast("密码已重设，用新密码登录");
          go("login");
        } else {
          loggedIn(await loop.registerComplete(challenge!, id, code, pw, name, marketing));
        }
      })}>{busy ? "请稍候…" : forgot ? "重设密码" : "注册并登录"}</button></>;
  }
  return (
    <Sheet icon="◎" title={tab === "login" ? "登录 Loop 账号" : tab === "register" ? "注册 Loop 账号" : "找回密码"} sub="登录后用积分付 AI 费用，不用再自己填模型 Key；积分在 Callfans 旗下产品通用" width={460} onClose={onClose}
      foot={foot}>
      {body}
      {err && <div className="down acct-err">{err}</div>}
    </Sheet>
  );
}

const CHANNEL = PAY_CHANNEL;

/** 充值: pick an amount and a channel, pay by scanning the QR shown here; waits for 已到账. */
export function RechargeSheet({ ctx, onClose, onPaid }: { ctx: Ctx; onClose: () => void; onPaid?: () => void }) {
  const [opts, setOpts] = useState<{ skus: { code: string; credits: number; amountYuan: number }[]; channels: string[] } | null>(null);
  const [sku, setSku] = useState<number | null>(null);
  const [ch, setCh] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [pay, setPay] = useState<{ order: Order; qrSvg: string | null; codeUrl: string } | null>(null);
  const poll = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => {
    loop.rechargeOptions().then((o) => {
      const skus = (Array.isArray(o.skus) ? o.skus : []) as any[];
      // Alipay only (WeChat orders are refused); the aggregator is shown as 支付宝支付 too.
      const usable = ((o.channels?.channels ?? []) as any[]).filter((c) => c.enabled && c.channel !== "wechat");
      const channels = usable.filter((c) => c.channel !== "mock").map((c) => c.channel as string);
      const all = channels.length ? channels : usable.map((c) => c.channel as string);
      setOpts({ skus, channels: all });
      setSku(skus[1]?.credits ?? skus[0]?.credits ?? null);
      setCh(all[0] ?? "");
    }).catch((e) => setErr(String(e)));
    return () => { if (poll.current) clearInterval(poll.current); };
  }, []);
  const create = async () => {
    if (sku == null || !ch) return;
    setBusy(true); setErr(null);
    try {
      const r = await loop.recharge(sku, ch);
      setPay({ order: r.order, qrSvg: r.qrSvg, codeUrl: r.pay?.codeUrl ?? "" });
      poll.current = setInterval(async () => {
        try {
          const o = await loop.rechargeOrder(r.order.id);
          setPay((p) => (p ? { ...p, order: o } : p));
          if (o.status !== "pending" && poll.current) { clearInterval(poll.current); poll.current = null; }
          if (o.status === "paid") { ctx.toast(`充值成功 · ${o.credits} 积分已到账`); onPaid?.(); }
        } catch { /* keep polling */ }
      }, 3000);
    } catch (e) { setErr(String(e)); } finally { setBusy(false); }
  };
  const cancel = async () => {
    if (pay?.order.status === "pending") await loop.rechargeClose(pay.order.id).catch(() => {});
    onClose();
  };
  const st = pay?.order.status;
  return (
    <Sheet icon="¥" title="充值积分" sub="积分在 Callfans 旗下产品和你自己的脚本里通用 · 1 积分 = ¥1 · 支付宝支付" width={520} onClose={cancel}
      foot={pay
        ? <><span className="nt">{st === "pending" ? "支付完成后这里会自动刷新" : ""}</span><span className="sp" /><button className="btn gh" onClick={cancel}>{st === "paid" ? "完成" : st === "pending" ? "取消订单" : "关闭"}</button></>
        : <><span className="sp" /><button className="btn gh" onClick={onClose}>取消</button><button className="btn pri" disabled={busy || sku == null || !ch} onClick={create}>{busy ? "下单中…" : "去支付"}</button></>}>
      {!opts && !err && <div className="dim">读取中…</div>}
      {opts && !pay && (
        <div className="form">
          <div className="rc-skus">
            {opts.skus.map((s) => (
              <button key={s.code} className={`rc-sku ${sku === s.credits ? "on" : ""}`} onClick={() => setSku(s.credits)}>
                <b>{s.credits.toLocaleString()} 积分</b><span>¥{Number(s.amountYuan).toFixed(2)}</span>
              </button>
            ))}
            {opts.skus.length === 0 && <div className="dim">暂时没有可充值的档位</div>}
          </div>
          <label>支付方式
            <div className="seg">{opts.channels.map((c) => <button key={c} className={ch === c ? "on" : ""} onClick={() => setCh(c)}>{CHANNEL[c] ?? c}</button>)}</div>
          </label>
          {opts.channels.length === 0 && <div className="down acct-hint">支付渠道暂时都没开放，稍后再试</div>}
        </div>
      )}
      {pay && (
        <div className="rc-pay">
          {st === "paid" ? <div className="rc-ok">✓ 支付成功，{pay.order.credits} 积分已到账</div>
            : st === "closed" ? <div className="down">订单已关闭（超时或已取消），请重新下单</div>
            : <>
              <div className="rc-qr" dangerouslySetInnerHTML={{ __html: pay.qrSvg ?? "" }} />
              <div className="rc-amt">¥{Number(pay.order.amountYuan).toFixed(2)} · {pay.order.credits} 积分</div>
              <div className="dim">用支付宝扫一扫付款 · 订单 {pay.order.outTradeNo}</div>
            </>}
        </div>
      )}
      {err && <div className="down acct-err">{err}</div>}
    </Sheet>
  );
}

/** Balance as people read it: 积分 with two decimals at most. */
export { credits as fmtCredits };
