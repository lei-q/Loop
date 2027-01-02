import { useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import type { Ctx } from "../../LoopApp";
import { invoke } from "../../transport";
import { SectionHead } from "../../ui/kit";
import "./Feishu.css";
import { UserError } from "../../ui/developerMode";

type Status = {
  brand: "feishu" | "lark";
  id: string;
  label: string;
  app: string;
  history: boolean;
  connected: boolean;
  bound: boolean;
  authorized: boolean;
  code: string;
  error: string;
  warning: string;
  scan: { active: boolean; qr: string; error: string };
};
const request = (action: string, args: Record<string, unknown> = {}) =>
  invoke<Status[]>("creative_feishu", { action, ...args });
const scope = "im:message.p2p_msg:readonly";
const platform = (brand: Status["brand"]) => brand === "lark" ? "Lark" : "飞书";
const botName = (s: Status) => s.label || "机器人 · " + s.app.slice(-6);
const summary = (s: Status) => s.scan.active ? "等待扫码" : s.error ? "连接异常"
  : !s.connected ? "正在连接" : s.bound ? "收录中" : s.authorized ? "等待首条消息" : "等待配对";

export function Feishu({ ctx }: { ctx: Ctx }) {
  const [bots, setBots] = useState<Status[]>([]);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const seq = useRef(0);
  const saved = bots.filter(b => b.app);
  const draft = bots.find(b => !b.app);
  const status = bots.find(b => b.id === selected) ?? bots.find(b => b.scan.active) ?? bots[0];
  useEffect(() => {
    if (busy) return;
    const read = async () => {
      const n = ++seq.current;
      try {
        const rows = await request("status");
        if (n === seq.current) {
          setBots(rows);
          setSelected(old => rows.some(b => b.id === old) ? old : (rows.find(b => b.scan.active) ?? rows[0])?.id ?? "");
        }
      } catch (e) {
        if (n === seq.current) setError(String(e));
      }
    };
    void read();
    const timer = setInterval(() => void read(), 1800);
    return () => {
      ++seq.current;
      clearInterval(timer);
    };
  }, [busy]);
  function select(id: string) {
    setError("");
    setSelected(id);
  }
  async function execute(bot: Status, action: string, args: Record<string, unknown> = {}) {
    if (action === "disconnect" &&
        !confirm("断开「" + botName(bot) + "」并清除它的本机凭证？其他机器人和已收录的内容会保留。")) return;
    ++seq.current;
    setBusy(true);
    select(bot.id);
    try {
      const rows = await request(action, { bot: bot.id, ...args });
      setBots(rows);
      if (action === "disconnect") setSelected(rows[0]?.id ?? "");
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <SectionHead title="飞书收录" sub="飞书和 Lark 可以同时连接。链接汇入同一个创意橱窗，照片、视频和文件存入「文件 → 收到」。">
        <button className="btn" onClick={ctx.back && ctx.nav.tab==="feishu" ? ctx.back : ()=>ctx.go({page:"space",id:"creative"})}>
          打开创意橱窗
        </button>
      </SectionHead>
      {saved.length > 0 && draft && (
        <section className="card set-card feishu-list" aria-label="飞书机器人">
          <div className="row2">
            <h3 className="h4" style={{ flex: 1, margin: 0 }}>我的机器人 · {saved.length}</h3>
            <button className="btn pri sm" disabled={busy || status === draft} onClick={() => select(draft.id)}>
              {draft.scan.active ? "继续扫码" : "＋ 添加机器人"}
            </button>
          </div>
          {saved.map(b => (
            <button key={b.id} className="feishu-bot" disabled={busy} aria-pressed={b === status}
              onClick={() => select(b.id)}>
              <span>{botName(b)}<small>{platform(b.brand)} · {b.app}</small></span>
              <span className={b.error ? "failed" : b.bound && b.connected ? "receiving" : ""}>{summary(b)}</span>
            </button>
          ))}
        </section>
      )}
      {error && <div role="alert" style={{ color: "var(--red)" }}><UserError error={error} /></div>}
      {status && <BotSettings key={status.id} ctx={ctx} status={status} busy={busy}
        execute={(action, args) => execute(status, action, args)} />}
    </>
  );
}

function BotSettings({ ctx, status, busy, execute }: {
  ctx: Ctx;
  status: Status;
  busy: boolean;
  execute: (action: string, args?: Record<string, unknown>) => Promise<void>;
}) {
  const id = status.app;
  const [manualBrand, setManualBrand] = useState<Status["brand"]>("feishu");
  const brand = id ? status.brand : manualBrand;
  const domain = brand === "lark" ? "larksuite.com" : "feishu.cn";
  const scanApp = id ? platform(brand) : "飞书或 Lark";
  const [app, setApp] = useState(id);
  const [secret, setSecret] = useState("");
  const [label, setLabel] = useState(status.label);
  const [history, setHistory] = useState(status.history);
  useEffect(() => {
    setApp(id);
    setHistory(status.history);
    setSecret("");
  }, [id, status.history]);
  async function run(action: string) {
    await execute(action === "connect" && brand === "lark" ? "connectLark" : action,
      action === "connect" ? { app, secret, history } : action === "scan" ? { history } : {});
    setSecret("");
  }
  const active = status.scan.active;
  const ready = status.bound && status.connected;
  const open = (url: string) => openUrl(url).catch(() => ctx.toast("无法打开，请检查默认浏览器", true));
  const permission = (key: string) =>
    open(
      "https://open." + domain + "/app/" +
        encodeURIComponent(id!) +
        "/auth?q=" +
        encodeURIComponent(key) +
        "&op_from=openapi",
    );
  const connect = () => run("scan");
  const problem = status.scan.error || (!active && (status.error || status.warning));
  const copy = (value: string) =>
    navigator.clipboard
      .writeText(value)
      .then(() => ctx.toast("已复制"))
      .catch(() => ctx.toast("请选中文字复制", true));
  return (
    <>
      <section className="card set-card" style={{ display: "grid", gap: 14, lineHeight: 1.65 }}>
        <div className="row2">
          <h3 className="h4" style={{ margin: 0, flex: 1 }}>
            {active
              ? "用" + scanApp + "扫码"
              : ready
                ? botName(status)
                : !id
                  ? "连接飞书或 Lark"
                  : status.bound
                    ? "正在重新连接"
                    : status.authorized
                      ? "发送第一条创意"
                      : "完成机器人配对"}
          </h3>
          {id && !active && (
            <span role="status" style={{ color: ready ? "var(--mint)" : "var(--fg3)" }}>
              {ready ? "● 收录中" : summary(status)}
            </span>
          )}
        </div>
        {id && !active && (
          <div className="row2">
            <input aria-label="机器人备注名" placeholder="备注名，例如工作号、个人号" maxLength={32}
              value={label} onChange={e => setLabel(e.target.value)} style={{ flex: 1, minWidth: 0 }} />
            <button className="btn sm" disabled={busy || label.trim() === status.label}
              onClick={() => { setLabel(label.trim()); void execute("rename", { label: label.trim() }); }}>
              保存备注
            </button>
          </div>
        )}
        {active ? (
          <div style={{ display: "grid", justifyItems: "center", gap: 12, textAlign: "center" }}>
            {status.scan.qr ? (
              <img
                src={status.scan.qr}
                width={268}
                height={268}
                alt={scanApp + "授权二维码"}
                style={{ background: "white", borderRadius: 12, maxWidth: "100%" }}
              />
            ) : (
              <span role="status">正在获取二维码…</span>
            )}
            <div>
              打开手机上的{scanApp}，使用「扫一扫」
              <br />
              <small>
                {id ? "确认给现有机器人补充收录权限。" : "确认创建「Loop 创意助手」并允许接收你发给它的单聊消息。"}
                企业可能需要管理员审批。
              </small>
            </div>
            <button className="btn gh" onClick={() => run("cancelScan")}>
              取消扫码
            </button>
          </div>
        ) : (
          <>
            {!id && (
              <>
                <div>
                  在手机上切换到要连接的账号，再用飞书或 Lark 扫码。Loop 会自动识别平台，创建机器人并填好所需权限。
                  <small>无需填写密钥。部分企业需要管理员批准应用。</small>
                </div>
                <div>
                  <button className="btn pri" disabled={!status || busy} onClick={connect}>
                    扫码连接飞书或 Lark
                  </button>
                </div>
              </>
            )}
            {id && (
              <>
                {status.authorized || status.bound ? (
                  <div>
                    把链接和描述放在同一条消息里发给机器人。
                    {!status.bound && "收到第一条链接后，这里会显示「收录中」。"}
                  </div>
                ) : (
                  <div>
                    已经有机器人？扫码补齐单聊权限和消息订阅，或在下方手动配对。
                    <div style={{ marginTop: 12 }}>
                      <button className="btn pri" disabled={busy} onClick={connect}>
                        扫码补齐权限
                      </button>
                    </div>
                  </div>
                )}
                {!status.authorized && !status.bound && (
                  <div className="row2">
                    {status.code ? (
                      <>
                        <code style={{ fontSize: 18, userSelect: "all" }}>{status.code}</code>
                        <button className="btn sm" onClick={() => copy(status.code)}>
                          复制配对码
                        </button>
                      </>
                    ) : (
                      <button className="btn sm" onClick={() => run("offer")}>
                        生成配对码
                      </button>
                    )}
                    <small>单独发送给机器人，10 分钟内有效。</small>
                  </div>
                )}
                <div className="row2">
                  <button
                    className={status.authorized || status.bound ? "btn pri" : "btn"}
                    onClick={() =>
                      open("https://applink." + domain + "/client/bot/open?appId=" + encodeURIComponent(id))
                    }
                  >
                    打开{platform(brand)}机器人 ↗
                  </button>
                  <button className="btn gh" onClick={()=>permission("im:resource")}>开通文件接收权限</button>
                  {(status.authorized || status.bound) && (
                    <button className="btn gh" disabled={busy} onClick={connect}>
                      重新扫码授权
                    </button>
                  )}
                </div>
                {!ready && (
                  <small>
                    收不到消息？先确认应用已发布、审批已通过。如果已有应用没有单聊权限，可直接前往权限管理。
                  </small>
                )}
                {!ready && (
                  <div>
                    <button className="btn sm" onClick={() => permission(scope)}>
                      去开通单聊权限 ↗
                    </button>
                  </div>
                )}
              </>
            )}
          </>
        )}
        {problem && (
          <div role="alert" style={{ color: "var(--red)" }}>
            {problem}
          </div>
        )}
        {!active && (
          <label
            style={{
              display: "flex",
              gap: 10,
              alignItems: "center",
              borderTop: "1px solid var(--line)",
              paddingTop: 12,
            }}
          >
            <input type="checkbox" checked={history} onChange={(e) => setHistory(e.target.checked)} />
            <span>
              补收电脑离线时的创意<small>需要额外授权读取历史消息。Loop 只补收配对后的机器人单聊。</small>
            </span>
          </label>
        )}
        {!active && id && history !== status.history && (
          <div>
            <button className="btn" onClick={() => (history ? connect() : run("connect"))} disabled={busy}>
              {history ? "扫码授权补收" : "保存并关闭补收"}
            </button>
          </div>
        )}
        {status?.warning && !active && id && (
          <div>
            <button className="btn sm" onClick={() => permission("im:message:readonly")}>
              去开通历史消息权限 ↗
            </button>
          </div>
        )}
      </section>
      {!active && (
        <details className="card set-card">
          <summary style={{ cursor: "pointer" }}>手动设置与排查</summary>
          <div style={{ display: "grid", gap: 12, lineHeight: 1.7, marginTop: 12 }}>
            {!id && (
              <label className="row2">
                机器人所属平台
                <select value={manualBrand} onChange={e => {
                  setManualBrand(e.target.value === "lark" ? "lark" : "feishu");
                  setApp("");
                  setSecret("");
                }}>
                  <option value="feishu">飞书（中国大陆）</option>
                  <option value="lark">Lark（海外版）</option>
                </select>
              </label>
            )}
            <div>
              1. 在{platform(brand)}开放平台选中或创建自建应用，添加机器人，复制「凭证与基础信息」里的两项内容。{" "}
              <button className="btn sm" onClick={() => open("https://open." + domain + "/app")}>
                打开开放平台 ↗
              </button>
            </div>
            <label style={{ display: "grid", gap: 5 }}>
              App ID
              <input readOnly={!!id} autoComplete="off" placeholder="cli_…" value={app} onChange={(e) => setApp(e.target.value)} />
            </label>
            <label style={{ display: "grid", gap: 5 }}>
              App Secret
              <input
                autoComplete="new-password"
                type="password"
                placeholder={id && app === id ? "留空沿用原密钥" : "请输入应用密钥"}
                value={secret}
                onChange={(e) => setSecret(e.target.value)}
              />
            </label>
            <div>
              <button className="btn pri" disabled={!status || busy || !app.trim()} onClick={() => run("connect")}>
                {id ? "保存并重连" : "保存并连接"}
              </button>
            </div>
            <div>
              2. 进入「权限管理 →
              开通权限」，切换到「应用身份权限」，搜索「获取用户发给机器人的单聊消息」，勾选并开通。已开通时可在已有权限列表查找。
            </div>
            <div className="row2">
              {id && (
                <button className="btn sm" onClick={() => permission(scope)}>
                  打开当前应用的单聊权限 ↗
                </button>
              )}
              <code>{scope}</code>
              <button className="btn sm gh" onClick={() => copy(scope)}>
                复制权限名
              </button>
            </div>
            <div>
              3. 保持 Loop 在线，进入「事件与回调 → 事件配置」，选择「使用长连接接收事件」，添加「接收消息」
              <code>im.message.receive_v1</code>。
            </div>
            <div>
              4. 在「版本管理与发布」创建并发布版本。确认自己在可用范围内，审批通过后，单独把配对码发给机器人。
            </div>
          </div>
        </details>
      )}
      <small className="dim">应用密钥以明文保存在本机工作库旁，请勿共享配置文件。</small>
      {id && !active && (
        <div>
          <button className="btn gh" disabled={busy} onClick={() => run("disconnect")}>
            断开此机器人并清除凭证
          </button>
        </div>
      )}
    </>
  );
}
