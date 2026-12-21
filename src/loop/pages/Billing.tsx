import { ReturnLedger } from "../ui/ReturnLedger";
import { useEffect, useState } from "react";
import { BillingView, Budget, CreditEntry, Credits, credits, dateTimeLabel, loop, onChanged, Order } from "../api";
import type { Ctx } from "../LoopApp";
import { Icon } from "../ui/icons";
import { AccountSheet, channelName, RechargeSheet, refreshAccount, useAccount } from "../ui/Account";

const yuan = (n: number) => (n === 0 ? "¥0" : n < 0.01 ? `¥${n.toFixed(4)}` : n < 100 ? `¥${n.toFixed(2)}` : `¥${n.toLocaleString("zh-CN", { maximumFractionDigits: 0 })}`);
const tok = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n));
const secs = (ms: number) => (ms >= 60_000 ? `${(ms / 60_000).toFixed(1)} 分钟` : `${(ms / 1000).toFixed(1)} 秒`);
const KIND: Record<string, string> = { grant: "到账", consume: "AI 用量", expire: "过期", refund: "退款", adjust: "调整", writeoff: "平台承担" };
const when = (iso: string) => { const d = new Date(iso); return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };

/**
 * 账单与用量 (prototype `openBilling`): what AI cost this month (by use, account, model, day),
 * the cloud phones, budgets; and the Loop 账号 — its credits, recharge, check-in and history.
 * Local numbers are ¥ at the prices in 设置; Loop 官方 credits are read from the account center
 * (it deducts them; Loop only reads).
 */
export function Billing({ ctx }: { ctx: Ctx }) {
  const [section, setSection] = useState("投入与产出");
  const [v, setV] = useState<BillingView | null>(null);
  const [sheet, setSheet] = useState<"login" | "register" | "recharge" | null>(null);
  const load = () => loop.billing().then(setV).catch((e) => ctx.toast(String(e), true));
  useEffect(() => onChanged(load, 30000), []);
  useEffect(() => { load(); }, []);
  const a = useAccount();
  const sections = ["投入与产出", "AI 用量", "账号与模型", "云手机", "预算与提醒"];
  if (a?.loggedIn) sections.push("积分记录");
  const current = sections.includes(section) ? section : sections[0];
  return (
    <div className="page bill">
      <div className="bill-h">
        <span className="bill-ic">¥</span>
        <div><h1 className="h1">账单与用量</h1><div className="dim">Loop 软件免费 · 只收云手机和 AI 用量</div></div>
      </div>

      <AccountCard ctx={ctx} openSheet={setSheet} />

      {v && (
        <>
          {(v.anomaly || v.cappedAccounts.length > 0) && (
            <div className="lockn warn" style={{ marginBottom: 14 }}>
              {v.anomaly ? <><Icon name="warning" size={14}/> 今天的 AI 花费是前 7 天平均的 {v.anomaly} 倍。</> : ""}
              {v.cappedAccounts.length ? ` ${v.cappedAccounts.join("、")} 今天的预算已用完，明天自动恢复。` : ""}
            </div>
          )}
          <div className="bil">
            <div><span>本月 AI 合计</span><b>{yuan(v.month.costCny)}</b><small>{v.month.calls.toLocaleString()} 次调用 · 预计月底 {yuan(v.projectedCny)}</small></div>
            <div><span>今天</span><b>{yuan(v.today.costCny)}</b><small>{v.today.calls} 次 · 模型耗时 {secs(v.today.ms)}</small></div>
            <div><span>上个月</span><b>{yuan(v.lastMonth.costCny)}</b><small>{v.lastMonth.calls.toLocaleString()} 次调用</small></div>
            <div><span>本月预算</span><b>{v.budget.monthlyCny ? yuan(v.budget.monthlyCny) : "不限"}</b>
              <small>{v.budget.monthlyCny ? <span className="bil-bar"><i style={{ width: `${Math.min(100, (v.month.costCny / v.budget.monthlyCny) * 100)}%` }} /></span> : "在预算与提醒中设置"}</small></div>
          </div>

          <div className="tabs" role="group" aria-label="账单明细">
            {sections.map(label => <button key={label} className={current === label ? "on" : ""}
              aria-pressed={current === label} onClick={() => setSection(label)}>{label}</button>)}
          </div>
          <div className="bill-detail">
            <div hidden={current !== "投入与产出"}>
              <ReturnLedger key={v.monthStart} v={v}/>
              <h2 className="bill-s">近 30 天</h2>
              <Daily days={v.daily} />
            </div>
            <div hidden={current !== "AI 用量"}>
              <h2 className="bill-s">AI 用量 · 按调用计费</h2>
              <table className="bill-t">
                <thead><tr><th>用在</th><th className="r">次数</th><th className="r">Token（入 / 出）</th><th className="r">模型耗时</th><th className="r">每次约</th><th className="r">本月</th></tr></thead>
                <tbody>
                  {v.byCap.map((r) => (
                    <tr key={r.key}><td>{r.label}</td><td className="r">{r.calls.toLocaleString()}</td><td className="r mono">{tok(r.tokensIn)} / {tok(r.tokensOut)}</td><td className="r">{secs(r.ms)}</td><td className="r">{yuan(r.calls ? r.costCny / r.calls : 0)}</td><td className="r"><b>{yuan(r.costCny)}</b></td></tr>
                  ))}
                  {v.byCap.length === 0 && <tr><td colSpan={6} className="dim">这个月还没有用过模型</td></tr>}
                </tbody>
                {v.byCap.length > 0 && <tfoot><tr><td><b>合计</b></td><td className="r">{v.month.calls.toLocaleString()}</td><td className="r mono">{tok(v.month.tokensIn)} / {tok(v.month.tokensOut)}</td><td className="r">{secs(v.month.ms)}</td><td /><td className="r"><b>{yuan(v.month.costCny)}</b></td></tr></tfoot>}
              </table>
              <div className="src">按「设置中的模型」里的价格估算；使用 Loop 官方模型时以账号的积分流水为准。</div>
            </div>
            <div hidden={current !== "账号与模型"}>
              <div className="bill-2">
                <div>
                  <h2 className="bill-s">按账号看用量</h2>
                  <Shares rows={v.byAccount} total={v.month.costCny} />
                </div>
                <div>
                  <h2 className="bill-s">按模型</h2>
                  <Shares rows={v.byModel} total={v.month.costCny} mono />
                </div>
              </div>
            </div>
            <div hidden={current !== "云手机"}>
              <h2 className="bill-s">云手机</h2>
              {v.cloudPhones.length ? (
                <table className="bill-t">
                  <thead><tr><th>手机</th><th>区域</th><th>云机编号</th><th>连接</th></tr></thead>
                  <tbody>{v.cloudPhones.map((p) => (
                    <tr key={p.id}><td>{p.name}</td><td>{p.region === "cn" ? "国内" : "海外"}</td><td className="mono">{p.code}</td>
                      <td className="dim">{p.endsAt ? `本次会话到 ${dateTimeLabel(p.endsAt)}，到期前自动续上` : "未连接"}{p.sessions && p.sessions > 1 ? ` · Loop 这次启动后续了 ${p.sessions - 1} 次` : ""}</td></tr>
                  ))}</tbody>
                </table>
              ) : <div className="dim bill-e">没有云手机。云手机的租用费在云手机平台结算，不在这里扣。</div>}
            </div>
            <div hidden={current !== "预算与提醒"}>
              <h2 className="bill-s">预算与提醒</h2>
              <BudgetForm ctx={ctx} b={v.budget} onSaved={load} />
            </div>
            {current === "积分记录" && <CreditHistory ctx={ctx}/>}
          </div>
        </>
      )}
      {!v && <div className="dim">读取中…</div>}

      {(sheet === "login" || sheet === "register") && <AccountSheet ctx={ctx} initial={sheet} onClose={() => setSheet(null)} />}
      {sheet === "recharge" && <RechargeSheet ctx={ctx} onClose={() => { setSheet(null); refreshAccount(); }} onPaid={() => { refreshAccount(); }} />}
    </div>
  );
}

/** The Loop 账号 at the top: logged out → why log in; logged in → credits and what to do. */
function AccountCard({ ctx, openSheet }: { ctx: Ctx; openSheet: (s: "login" | "register" | "recharge") => void }) {
  const a = useAccount();
  const [c, setC] = useState<Credits | null>(null);
  const [checkin, setCheckin] = useState(false); // 签到 is a campaign: shown only while the account center has it on
  const [cErr, setCErr] = useState<string | null>(null);
  const loadCredits = () => { setCErr(null); loop.credits().then(setC).catch((e) => setCErr(String(e))); loop.checkinEnabled().then(setCheckin).catch(() => setCheckin(false)); };
  useEffect(() => { if (a?.loggedIn) loadCredits(); else setC(null); }, [a?.loggedIn, a?.outOfCredits]);
  if (!a) return null;
  if (!a.loggedIn) {
    return (
      <div className="card acct-card">
        <div className="acct-av"><Icon name="account" size={22}/></div>
        <div style={{ flex: 1 }}>
          <b>登录 Loop 账号，用积分付 AI 费用</b>
          <div className="dim">登录后 Loop 官方的模型自动可用，不用自己找 Key；用多少扣多少积分，随时充值。不登录也可以在「设置」里填自己的 Key。</div>
        </div>
        <button className="btn gh" onClick={() => openSheet("register")}>注册</button>
        <button className="btn pri" onClick={() => openSheet("login")}>登录</button>
      </div>
    );
  }
  const low = c ? c.totalMicro < 5_000_000 : false;
  return (
    <div className={`card acct-card ${a.outOfCredits || low ? "low" : ""}`}>
      <div className="acct-av">{(a.displayName || a.username).slice(0, 1)}</div>
      <div style={{ flex: 1, minWidth: 0 }}>
        <b>{a.displayName || a.username}</b><span className="dim"> · {a.phone || a.email || a.username}</span>
        <div className="dim acct-key">
          {a.key === "ok" ? <><Icon name="check" size={14}/> Loop 官方模型已接上，用量从积分里扣</> : a.key === "pending" ? (a.keyError || "正在接上 Loop 官方模型…") : a.key === "error" ? <span className="down">模型密钥没拿到：{a.keyError} <a onClick={() => loop.accountKey().then(() => ctx.toast("已重新获取")).catch((e) => ctx.toast(String(e), true))}>重试</a></span> : ""}
        </div>
        {(a.outOfCredits || low) && <div className="down acct-key">{a.outOfCredits ? "积分不足，用 Loop 官方的模型调用被拒绝了。" : "积分快用完了。"}充值后自动恢复。</div>}
      </div>
      <div className="acct-bal">
        <span>积分余额（账户通用）</span>
        <b>{c ? credits(c.totalMicro) : cErr ? "—" : "…"}</b>
        <small>{c ? (c.expiringSoonMicro ? `${credits(c.expiringSoonMicro)} 即将过期` : "Callfans 旗下产品共用") : cErr ?? ""}</small>
      </div>
      <div className="acct-acts">
        <button className="btn pri" onClick={() => openSheet("recharge")}>充值</button>
        {checkin && <button className="btn gh" onClick={() => loop.checkin().then((r) => { ctx.toast(r?.amountMicro > 0 ? `签到成功 · +${credits(r.amountMicro)} 积分` : "今天已经签到过了"); loadCredits(); }).catch((e) => ctx.toast(String(e), true))}>签到</button>}
        <button className="btn gh" onClick={() => loop.logout().then(() => ctx.toast("已退出登录 · Loop 官方的密钥已从本机移除")).catch((e) => ctx.toast(String(e), true))}>退出</button>
      </div>
    </div>
  );
}

/** Shares of this month's spend (one hue: it's magnitude, not identity). */
function Shares({ rows, total, mono }: { rows: BillingView["byAccount"]; total: number; mono?: boolean }) {
  if (!rows.length) return <div className="dim bill-e">还没有数据</div>;
  return (
    <div className="bars3">
      {rows.slice(0, 8).map((r) => {
        const pct = total > 0 ? (r.costCny / total) * 100 : 0;
        return (
          <div key={r.key || "-"} title={`${r.label}：${yuan(r.costCny)} · ${r.calls} 次`}>
            <span className={mono ? "mono" : ""}>{r.label}</span>
            <span className="tr"><i style={{ width: `${Math.max(pct, r.costCny > 0 ? 2 : 0)}%` }} /></span>
            <b>{yuan(r.costCny)}</b>
          </div>
        );
      })}
    </div>
  );
}

/** Cost per day, last 30 days: bars, the hovered one says its day, cost and calls. */
function Daily({ days }: { days: BillingView["daily"] }) {
  const [hi, setHi] = useState<number | null>(null);
  const max = Math.max(...days.map((d) => d.costCny), 0.0001);
  const h = hi != null ? days[hi] : days[days.length - 1];
  const day = (t: number) => { const d = new Date(t); return `${d.getMonth() + 1} 月 ${d.getDate()} 日`; };
  return (
    <div className="daily">
      <div className="daily-tip">{day(h.start)}{hi == null ? "（今天）" : ""} · <b>{yuan(h.costCny)}</b> · {h.calls} 次调用</div>
      <div className="daily-bars" onMouseLeave={() => setHi(null)}>
        {days.map((d, i) => (
          <div key={d.start} className={`daily-c ${hi === i ? "hi" : ""}`} onMouseEnter={() => setHi(i)}>
            <i style={{ height: `${d.costCny > 0 ? Math.max(4, (d.costCny / max) * 100) : 0}%` }} />
          </div>
        ))}
      </div>
      <div className="daily-ax dim"><span>{day(days[0].start)}</span><span>最高 {yuan(max)} / 天</span><span>今天</span></div>
    </div>
  );
}

function BudgetForm({ ctx, b, onSaved }: { ctx: Ctx; b: Budget; onSaved: () => void }) {
  const [m, setM] = useState(b.monthlyCny ? String(b.monthlyCny) : "");
  const [d, setD] = useState(b.accountDailyCny ? String(b.accountDailyCny) : "");
  const [r, setR] = useState(b.alertRatio ? String(Math.round(b.alertRatio * 100 - 100)) : "");
  const num = (s: string) => Math.max(0, Number(s) || 0);
  const save = () => loop.setBudget({ monthlyCny: num(m), accountDailyCny: num(d), alertRatio: r ? 1 + num(r) / 100 : 0 })
    .then(() => { ctx.toast("预算已保存"); onSaved(); }).catch((e) => ctx.toast(String(e), true));
  return (
    <div className="pnl kvp wide">
      <div className="r"><span>每月预算上限</span><span className="bud"><span>¥</span><input value={m} onChange={(e) => setM(e.target.value)} placeholder="不限" inputMode="decimal" />
        <span className="dim">用完后不再调用模型：按脚本能做的照常做，要看屏幕、写回复的步骤停下等你</span></span></div>
      <div className="r"><span>单个账号日上限</span><span className="bud"><span>¥</span><input value={d} onChange={(e) => setD(e.target.value)} placeholder="不限" inputMode="decimal" />
        <span className="dim">某个号当天花到这个数就停用模型，第二天自动恢复</span></span></div>
      <div className="r"><span>用量异常提醒</span><span className="bud"><span>高</span><input value={r} onChange={(e) => setR(e.target.value)} placeholder="不提醒" inputMode="numeric" /><span>%</span>
        <span className="dim">比前 7 天平均高这么多时，在这里提醒你</span></span></div>
      <div className="r"><span /><span><button className="btn sm pri" onClick={save}>保存</button></span></div>
    </div>
  );
}

/** 积分流水 and 充值订单 from the account center. */
function CreditHistory({ ctx }: { ctx: Ctx }) {
  const [tab, setTab] = useState<"ledger" | "orders">("ledger");
  const [ledger, setLedger] = useState<CreditEntry[] | null>(null);
  const [orders, setOrders] = useState<Order[] | null>(null);
  useEffect(() => {
    if (tab === "ledger" && !ledger) loop.creditLedger(50).then(setLedger).catch((e) => { setLedger([]); ctx.toast(String(e), true); });
    if (tab === "orders" && !orders) loop.rechargeOrders().then(setOrders).catch((e) => { setOrders([]); ctx.toast(String(e), true); });
  }, [tab]);
  return (
    <>
      <h2 className="bill-s">积分记录
        <span className="seg seg-sm" style={{ marginLeft: 12 }}>
          <button className={tab === "ledger" ? "on" : ""} onClick={() => setTab("ledger")}>流水</button>
          <button className={tab === "orders" ? "on" : ""} onClick={() => setTab("orders")}>充值订单</button>
        </span>
      </h2>
      {tab === "ledger" && (
        <table className="bill-t">
          <thead><tr><th>时间</th><th>类型</th><th>说明</th><th className="r">积分</th></tr></thead>
          <tbody>
            {(ledger ?? []).map((x) => {
              const v = Math.abs(x.amountMicro);
              const sign = x.direction === "credit" ? "+" : x.direction === "debit" ? "−" : "";
              return <tr key={x.entryId}><td className="dim">{when(x.occurredAt)}</td><td>{KIND[x.kind] ?? x.kind}</td><td className="dim">{x.reason}</td>
                <td className={`r mono ${x.direction === "credit" ? "up" : ""}`}>{sign}{credits(v)}</td></tr>;
            })}
            {ledger?.length === 0 && <tr><td colSpan={4} className="dim">还没有记录</td></tr>}
            {!ledger && <tr><td colSpan={4} className="dim">读取中…</td></tr>}
          </tbody>
        </table>
      )}
      {tab === "orders" && (
        <table className="bill-t">
          <thead><tr><th>下单时间</th><th>积分</th><th>金额</th><th>方式</th><th>状态</th></tr></thead>
          <tbody>
            {(orders ?? []).map((o) => (
              <tr key={o.id}><td className="dim">{when(o.createdAt)}</td><td>{o.credits}</td><td>¥{Number(o.amountYuan).toFixed(2)}</td><td>{channelName(o.channel)}</td>
                <td className={o.status === "paid" ? "up" : "dim"}>{o.status === "paid" ? "已到账" : o.status === "pending" ? "待支付" : "已关闭"}</td></tr>
            ))}
            {orders?.length === 0 && <tr><td colSpan={5} className="dim">还没有充值过</td></tr>}
            {!orders && <tr><td colSpan={5} className="dim">读取中…</td></tr>}
          </tbody>
        </table>
      )}
      <div className="src">积分由 Callfans 账号中心记账和扣减，这里只读；流水和订单是整个账户的（各产品共用一个积分池）。</div>
    </>
  );
}
