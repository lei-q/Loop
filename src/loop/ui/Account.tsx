import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { listen } from "../transport";
import { openUrl } from "@tauri-apps/plugin-opener";
import { AccountState, credits, loop, Order } from "../api";
import type { Ctx } from "../LoopApp";
import { Sheet } from "./Sheet";
import { Icon } from "./icons";
import { Logo } from "./Logo";

/**
 * Loop 账号: one store for the whole app (title bar, 账单与用量, 模型设置), refreshed by
 * `loop://account`. Login, register and recharge all happen in Loop's own sheets; the account
 * center's page only appears (in an app window) when it asks for something the form can't do.
 */
let acct: AccountState | null = null;
const subs = new Set<() => void>();
let started = false;
let revision = 0;
const changed = () => subs.forEach((f) => f());

function publish(s: AccountState) {
  revision++;
  acct = s;
  changed();
}

export function refreshAccount() {
  const request = ++revision;
  return loop.me().then((s) => {
    if (request === revision) publish(s);
    return acct;
  }).catch(() => null);
}

function start() {
  if (started) return;
  started = true;
  listen<AccountState>("loop://account", (e) => publish(e.payload)).catch(() => {}).then(refreshAccount);
}

const userAvatarKey = "loop.user.avatar";
const userAvatarEvent = "loop-user-avatar";
export const userAvatarSrc = () => localStorage.getItem(userAvatarKey) || undefined;
const listenUserAvatar = (fn: () => void) => {
  window.addEventListener(userAvatarEvent, fn);
  return () => window.removeEventListener(userAvatarEvent, fn);
};

export async function changeUserAvatar(file?: File) {
  if (!file) localStorage.removeItem(userAvatarKey);
  else {
    const img = await createImageBitmap(file);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 112;
    const side = Math.min(img.width, img.height);
    canvas.getContext("2d")!.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, 112, 112);
    img.close();
    localStorage.setItem(userAvatarKey, canvas.toDataURL("image/webp", .88));
  }
  window.dispatchEvent(new Event(userAvatarEvent));
}

export function UserAvatar({ size = 24, label = "你" }: { size?: number; label?: string }) {
  const src = useSyncExternalStore(listenUserAvatar, userAvatarSrc, () => undefined);
  return <span className="user-face" style={{ width: size, height: size, fontSize: Math.max(10, size * .42) }} aria-label={label}>
    {src ? <img src={src} alt="" /> : label.trim().slice(0, 1) || "你"}
  </span>;
}

export function useAccount(): AccountState | null {
  start();
  return useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => acct);
}

/** A configured personal or local chat model works independently of the Loop account. */
export function useIndependentChat(check: boolean) {
  const [independent, setIndependent] = useState<boolean>();
  useEffect(() => {
    if (!check) { setIndependent(undefined); return; }
    let live = true;
    loop.settings().then(s => {
      const chat = s.caps.find(c => c.id === "chat");
      if (live) setIndependent(!!chat?.configured && !!chat.route &&
        (chat.route.provider !== "loop" || !s.providers.loop?.managedBy));
    }).catch(() => { if (live) setIndependent(false); });
    return () => { live = false; };
  }, [check]);
  return independent;
}

export function AccountEntry({ ctx }: { ctx: Ctx }) {
  const account = useAccount();
  const ready = account?.loggedIn && account.key === "ok";
  const name = account?.displayName || account?.username || "Loop 账号";
  const label = !account?.loggedIn ? "登录 Loop" : !ready ? (account.key === "error" ? "AI 连接失败" : "AI 连接中")
    : account.outOfCredits ? "积分不足 · 去充值" : name;
  const title = ready && !account.outOfCredits ? name + " · 账单与用量" : label;
  return <button className={`tbb loop-account-entry ${account?.loggedIn && (!ready || account.outOfCredits) ? "warn" : ""}`}
    title={title} aria-label={title} onClick={() => ready ? ctx.go({page:"settings", tab:"billing"}) : ctx.openLoopAccount()}>
    <UserAvatar size={19} label={name} />
    <span>{label}</span>
  </button>;
}

const PW_RULE = "10 位以上，同时有大写字母、小写字母、数字和符号";
const pwOk = (p: string) => p.length >= 10 && /[a-z]/.test(p) && /[A-Z]/.test(p) && /\d/.test(p) && /[^A-Za-z0-9]/.test(p);

/**
 * The account center rejects some passwords this page's rule lets through (its policy is the
 * final say). When that happens to one that looks fine here, say so — the bare「不符合安全策略」
 * next to a password that has everything the rule asks for reads as a bug in the form.
 */
export function explainPasswordError(msg: string, pw: string): string {
  if (!/密码|password/i.test(msg) || !pwOk(pw)) return msg;
  return `${msg}\n这个密码已经满足上面的规则，是账号中心又拒绝了它。常见原因：含有手机号、邮箱、账号名或 callfans 之类的词，和旧密码一样，或者太常见。换一个再试；还不行，把这条提示发给管理员排查。`;
}

const TERMS_URL = "https://callfansai.com/#/terms";
const PRIVACY_URL = "https://callfansai.com/#/privacy";
const openDoc = (url: string) => { openUrl(url).catch(() => { window.open(url, "_blank"); }); };

/** 「我已阅读并同意《服务条款》和《隐私政策》」 with both documents one click away. */
function AgreeText({ version }: { version?: string }) {
  return (
    <>我已阅读并同意<a onClick={(e) => { e.preventDefault(); openDoc(TERMS_URL); }}>《服务条款》</a>和<a onClick={(e) => { e.preventDefault(); openDoc(PRIVACY_URL); }}>《隐私政策》</a>{version ? <span className="dim">（{version} 版）</span> : null}</>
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
export function AccountSheet({ ctx, initial = "login", onClose, welcome = false }: {
  ctx: Ctx; initial?: "login" | "register" | "forgot"; onClose: () => void; welcome?: boolean;
}) {
  const [tab, setTab] = useState(initial);
  const [id, setId] = useState("");
  const [pw, setPw] = useState("");
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [challenge, setChallenge] = useState<string | null>(null);
  const [masked, setMasked] = useState("");
  const [agree, setAgree] = useState(false);
  // The login page asks for the same tick every time; remember the user's own earlier one.
  const [loginAgree, setLoginAgree] = useState(() => localStorage.getItem("loop-login-consent") === "1");
  const tickLogin = (v: boolean) => { setLoginAgree(v); localStorage.setItem("loop-login-consent", v ? "1" : "0"); };
  const [rememberLogin, setRememberLogin] = useState(() => localStorage.getItem("loop-login-remember") !== "0");
  const tickRememberLogin = (v: boolean) => { setRememberLogin(v); localStorage.setItem("loop-login-remember", v ? "1" : "0"); };
  const [marketing, setMarketing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [waitWindow, setWaitWindow] = useState(false);
  const [left, setLeft] = useCountdown();
  const [docs, setDocs] = useState<{ termsVersion: string; privacyVersion: string } | null>(null);
  const a = useAccount();
  useEffect(() => { if (tab === "register" && !docs) loop.accountDocuments().then(setDocs).catch(() => {}); }, [tab]);
  useEffect(() => {
    if (!a?.loggedIn) return;
    if (waitWindow && id && pw && tab === "login") void loop.rememberLoginCredentials(id, pw, rememberLogin).catch(e => ctx.toast(String(e), true));
    setPw(""); setCode(""); setChallenge(null); setWaitWindow(false); setErr(null);
  }, [a?.loggedIn]);
  useEffect(() => {
    if (a?.loggedIn && a.key === "ok") {
      ctx.toast(a.outOfCredits ? "已登录，积分不足，请先充值" : "已登录，Loop 官方 AI 已连接");
      onClose();
    }
  }, [a?.loggedIn, a?.key]);
  useEffect(() => {
    const un = listen<string>("loop://account-error", (e) => {
      if (tab === "register" && waitWindow) registrationLoginFailed(e.payload);
      else setErr(e.payload);
      setWaitWindow(false);
    });
    return () => { un.then((f) => f()).catch(() => {}); };
  }, [tab, waitWindow]);
  const go = (t: typeof tab) => { setTab(t); setErr(null); setChallenge(null); setCode(""); setPw(""); };
  function registrationLoginFailed(message: string) {
    localStorage.setItem("loop-has-account", "1");
    go("login");
    setErr("账号已注册，请用刚设置的密码登录。\n" + message);
  }
  const run = async (f: () => Promise<void>) => {
    if (busy) return;
    setBusy(true); setErr(null);
    try { await f(); } catch (e) { setErr(explainPasswordError(String(e), pw)); } finally { setBusy(false); }
  };
  const loggedIn = async (r: { done?: boolean; window?: boolean }) => {
    if (r.window) setWaitWindow(true);
    else if (!acct?.loggedIn && !(await refreshAccount())?.loggedIn) {
      if (tab === "register") registrationLoginFailed("暂时无法确认登录状态。");
      else setErr("未能确认登录状态，请重新登录。");
    }
  };
  const send = (forgot: boolean) => run(async () => {
    const r = forgot ? await loop.forgotStart(id) : await loop.registerStart(id, agree);
    setCode("");
    setChallenge(r.challengeId);
    setMasked("maskedIdentifier" in r ? (r as any).maskedIdentifier : id);
    setLeft(r.resendAfterSeconds || 60);
  });
  let body: React.ReactNode;
  let foot: React.ReactNode;
  const cancel = !welcome && <button className="btn gh" onClick={onClose}>取消</button>;
  const title = a?.loggedIn ? (a.key === "error" ? "AI 连接失败" : "正在连接 Loop 官方 AI")
    : tab === "login" ? "登录 Loop 账号" : tab === "register" ? "注册 Loop 账号" : "找回密码";
  if (a?.loggedIn) {
    body = <div role="status" className="acct-p">
      <p>已登录 {a.displayName || a.username}，无需重复登录。</p>
      <p className={a.key === "error" ? "down" : "dim"}>{a.keyError || (a.key === "error" ? "暂时无法连接官方 AI，请检查网络后重试。" : "连接成功后会自动继续。")}</p>
    </div>;
    foot = <><button className="btn gh" disabled={busy} onClick={() => run(async () => {
      await loop.logout(); go("login"); setId("");
    })}>切换账号</button><span className="sp"/>
      <button className="btn pri" disabled={busy} onClick={() => run(async () => {
        const state = await loop.accountKey();
        if (acct?.loggedIn && acct.username === a.username) publish(state);
      })}>{busy ? "连接中…" : "重新连接"}</button></>;
  } else if (waitWindow) {
    body = <p className="acct-p">账号中心需要你多确认一步，已经在 Loop 里打开了登录窗口，在那里完成就好。完成后这里会自动登录。</p>;
    foot = <><button className="btn gh" onClick={() => { setWaitWindow(false); if (tab === "register") go("login"); }}>返回登录</button><span className="sp" /><button className="btn pri" onClick={() => loop.loginWindow(id).catch((e) => setErr(String(e)))}>重新打开窗口</button></>;
  } else if (tab === "login") {
    body = (
      <div className="form">
        <label>手机号或邮箱<input autoFocus value={id} onChange={(e) => setId(e.target.value)} placeholder="13800138000 或 name@example.com" autoComplete="username" /></label>
        <label>密码<input type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="current-password"
          onKeyDown={(e) => { if (e.key === "Enter" && id && pw && loginAgree) run(async () => loggedIn(await loop.login(id, pw, loginAgree, rememberLogin))); }} /></label>
        <div className="acct-agree"><label><input type="checkbox" checked={loginAgree} onChange={(e) => tickLogin(e.target.checked)} /><AgreeText /></label></div>
        <label className="acct-agree"><input type="checkbox" checked={rememberLogin} onChange={(e) => tickRememberLogin(e.target.checked)} />记住账号密码，登录过期后自动登录</label>
        <div className="acct-links"><button disabled={busy} onClick={() => go("forgot")}>忘记密码</button><span className="sp" />还没有账号？<button disabled={busy} onClick={() => go("register")}>注册账号</button></div>
      </div>
    );
    foot = <><span className="sp" />{cancel}
      <button className="btn pri" disabled={busy || !id.trim() || !pw || !loginAgree} title={!loginAgree ? "先勾选同意《服务条款》和《隐私政策》" : undefined} onClick={() => run(async () => loggedIn(await loop.login(id, pw, loginAgree, rememberLogin)))}>{busy ? "登录中…" : "登录"}</button></>;
  } else {
    const forgot = tab === "forgot";
    const sendCode = <button className={challenge ? "btn sm" : "btn pri"} disabled={busy || !id.trim() || left > 0 || (!forgot && !agree)}
      onClick={() => send(forgot)}>{left > 0 ? `${left} 秒后可重发` : busy ? "发送中…" : challenge ? "重新发送" : "发送验证码"}</button>;
    body = (
      <div className="form">
        {!challenge ? <label>手机号或邮箱
          <input autoFocus disabled={busy} value={id} onChange={e => setId(e.target.value)} placeholder="13800138000 或 name@example.com" />
        </label> : <>
          <div className="acct-links"><span role="status">验证码已发到 {masked}，5 分钟内有效</span>
            <span className="sp"/><button disabled={busy} onClick={() => go(tab)}>修改</button></div>
          <div className="acct-row">
            <input autoFocus aria-label="验证码" value={code} onChange={e => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              placeholder="6 位数字" inputMode="numeric" autoComplete="one-time-code" />
            {sendCode}
          </div>
          <label>{forgot ? "新密码" : "密码"}<input type="password" value={pw} onChange={e => setPw(e.target.value)} placeholder={PW_RULE} autoComplete="new-password" /></label>
          {pw && !pwOk(pw) && <div className="down acct-hint">{PW_RULE}</div>}
          {!forgot && <label>昵称（可选）<input value={name} onChange={e => setName(e.target.value)} maxLength={40} /></label>}
        </>}
        {!forgot && (
          <div className="acct-agree">
            <label><input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} /><AgreeText version={docs?.termsVersion} /></label>
            {challenge && <label><input type="checkbox" checked={marketing} onChange={(e) => setMarketing(e.target.checked)} />接收活动和优惠消息</label>}
          </div>
        )}
        <div className="acct-links"><button disabled={busy} onClick={() => go("login")}>已有账号，去登录</button></div>
      </div>
    );
    const ready = challenge && code.length === 6 && pwOk(pw) && (forgot || agree);
    foot = <><span className="sp" />{cancel}
      {!challenge ? sendCode : <button className="btn pri" disabled={busy || !ready} onClick={() => run(async () => {
        if (forgot) {
          await loop.forgotReset(challenge!, id, code, pw);
          ctx.toast("密码已重设，用新密码登录");
          go("login");
        } else {
          const result = await loop.registerComplete(challenge!, id, code, pw, name, marketing, agree);
          if (result.loginError !== undefined) registrationLoginFailed(result.loginError);
          else await loggedIn(result);
        }
      })}>{busy ? "请稍候…" : forgot ? "重设密码" : "注册并登录"}</button>}</>;
  }
  const content = <>{body}{err && <div role="alert" className="down acct-err">{err}</div>}</>;
  if (welcome) return <section className="loop-welcome card" aria-label="Loop 账号">
    <div className="welcome-brand"><Logo size={32} mood={busy ? "observing" : "idle"}/>Loop</div>
    <h1>{title}</h1>
    {!a?.loggedIn && !challenge && !waitWindow && <p className="dim">{tab === "forgot" ? "用注册时的手机号或邮箱接收验证码。" : "先登录 Loop，再添加社媒账号。官方 AI 按用量扣积分。"}</p>}
    {content}
    <footer>{foot}</footer>
  </section>;
  return <Sheet icon="◎" title={title} sub={a?.loggedIn ? undefined : "登录后即可使用 Loop 官方 AI，按用量扣积分"} width={460}
    onClose={onClose} foot={foot}>{content}</Sheet>;
}

/** 充值 only takes 支付宝 now (微信 is refused with 400); the 汇付 aggregate channel is shown to users as 支付宝. */
const CHANNEL: Record<string, string> = { alipay: "支付宝支付", huifu: "支付宝支付", mock: "测试支付" };
export const channelName = (c: string) => CHANNEL[c] ?? c;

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
      const channels = ((o.channels?.channels ?? []) as any[]).filter((c) => c.enabled && c.channel !== "mock" && c.channel !== "wechat").map((c) => c.channel as string);
      const all = channels.length ? channels : ((o.channels?.channels ?? []) as any[]).filter((c) => c.enabled && c.channel !== "wechat").map((c) => c.channel as string);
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
            <div className="seg">{opts.channels.map((c) => <button key={c} className={ch === c ? "on" : ""} onClick={() => setCh(c)}>{channelName(c)}</button>)}</div>
          </label>
          {opts.channels.length === 0 && <div className="down acct-hint">支付渠道暂时都没开放，稍后再试</div>}
        </div>
      )}
      {pay && (
        <div className="rc-pay">
          {st === "paid" ? <div className="rc-ok"><Icon name="check" size={14}/> 支付成功，{pay.order.credits} 积分已到账</div>
            : st === "closed" ? <div className="down">订单已关闭（超时或已取消），请重新下单</div>
            : <>
              <div className="rc-qr" dangerouslySetInnerHTML={{ __html: pay.qrSvg ?? "" }} />
              <div className="rc-amt">¥{Number(pay.order.amountYuan).toFixed(2)} · {pay.order.credits} 积分</div>
              <div className="dim">用{channelName(pay.order.channel)}扫一扫付款 · 订单 {pay.order.outTradeNo}</div>
            </>}
        </div>
      )}
      {err && <div className="down acct-err">{err}</div>}
    </Sheet>
  );
}

/** Balance as people read it: 积分 with two decimals at most. */
export { credits as fmtCredits };
