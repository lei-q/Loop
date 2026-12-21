import { useEffect, useState } from "react";
import { DiagCheck, loop } from "../api";
import { Icon, type IconName } from "./icons";

const MARK: Record<string, IconName> = { ok: "check", warn: "warning", fail: "close", skip: "clock" };

/**
 * 连接排查: one click runs every check between Loop and the phone (adb, 授权, 画面, 触控 …)
 * and shows what to do about the first one that fails; below it, the same steps by hand.
 * `serial` may be a phone not in Loop yet (添加手机); empty = no phone picked yet: only adb itself
 * and what phones adb sees (首次使用 / 添加手机 with an empty list).
 */
export function Diagnose({ serial, brand, auto = false, manual = true }: { serial: string; brand?: string; auto?: boolean; manual?: boolean }) {
  const [checks, setChecks] = useState<DiagCheck[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setErr(null);
    try { setChecks(await loop.diagnose(serial)); } catch (e) { setErr(String(e)); } finally { setBusy(false); }
  };
  useEffect(() => { setChecks(null); if (auto) run(); }, [serial, auto]);
  const bad = checks?.find((c) => c.status === "fail");
  return (
    <div className="dgn">
      <div className="dgn-h">
        <div>
          <b>连接排查</b>
          <div className="dim">{busy ? "正在逐项检查…（约 5–15 秒）" : checks ? (bad ? `卡在「${bad.title}」，按下面的步骤处理` : checks.some((c) => c.status === "warn") ? "能用，有一点需要注意" : "全部正常") : serial ? "画面出不来、点不动、连不上时，先点这里" : "还没有手机可选：先查电脑上的 adb，和 adb 看到了哪些手机"}</div>
        </div>
        <button className="btn sm pri" disabled={busy} onClick={run}>{busy ? "检查中…" : checks ? "再查一次" : "开始排查"}</button>
      </div>
      {err && <div className="dgn-err">{err}</div>}
      {checks && (
        <div className="dgn-list">
          {checks.map((c) => (
            <div key={c.key} className={`dgn-it ${c.status}`}>
              <span className="dgn-mk"><Icon name={MARK[c.status]} size={14}/></span>
              <div className="dgn-tx">
                <div className="dgn-t">{c.title}<span className="dim">{c.detail}</span></div>
                {c.fix.length > 0 && <ol className="dgn-fix">{c.fix.map((f, i) => <li key={i}>{f}</li>)}</ol>}
              </div>
            </div>
          ))}
        </div>
      )}
      {manual && <Manual brand={brand} />}
    </div>
  );
}

/** 调试手册 (also doc/DEVICE_DEBUG.md): the steps by hand, for when the checks can't run. */
export function Manual({ brand, only, initial }: { brand?: string; only?: string[]; initial?: string }) {
  const b = (brand ?? "").toLowerCase();
  const [open, setOpen] = useState<string | null>(initial ?? null);
  const sec = (id: string, title: string, body: React.ReactNode) => only && !only.includes(id) ? null : (
    <div className={`man-s ${open === id ? "on" : ""}`}>
      <button className="man-h" aria-expanded={open === id} onClick={() => setOpen(open === id ? null : id)}><span>{initial ? title.slice(2) : title}</span><span className="dim">{open === id ? "收起" : "展开"}</span></button>
      {open === id && <div className="man-b">{body}</div>}
    </div>
  );
  return (
    <div className="man">
      {!initial && <div className="man-title">调试手册</div>}
      {sec("usb", "① 用 USB 线连接", <ol>
        <li>打开手机设置中的关于手机，连续点「版本号」7 次，打开开发者选项</li>
        <li>「开发者选项」里打开「USB 调试」</li>
        <li>用能传数据的线（不是只能充电的线）直接插电脑，尽量不要经过扩展坞</li>
        <li>手机弹出「USB 用于」时选「传输文件」</li>
        <li>弹出「允许 USB 调试吗？」：勾选「一律允许使用这台计算机进行调试」，点「允许」</li>
        <li>回到 Loop「添加手机」，列表里会出现这部手机</li>
      </ol>)}
      {sec("wifi", "② 用无线连接", <ol>
        <li>最稳的办法：先按 ① 用 USB 连上，在「添加手机」里选中它点「改用无线连接」：Loop 把它固定在 5555 端口并填好地址，之后可以拔线（手机重启后要再做一次）</li>
        <li>只用「无线调试」（Android 11+）。在开发者选项中打开无线调试，再选择使用配对码配对设备。配对后在「IP 地址和端口」里看到的地址才是连接地址，每次打开无线调试端口都会变</li>
        <li>手机和电脑必须在同一个 Wi‑Fi；公司 / 酒店网络常常不让设备互相访问，换手机热点试试</li>
        <li>手机长时间锁屏会断开无线调试：接管前先点亮屏幕</li>
      </ol>)}
      {sec("brand", "③ 各品牌要多开的开关", <ul>
        <li className={/xiaomi|redmi|poco/.test(b) ? "hl" : ""}>小米 / 红米：「USB 调试（安全设置）」和「USB 安装」都打开（需要登录小米账号、插 SIM 卡），否则电脑点不了手机</li>
        <li className={/oppo|oneplus|realme/.test(b) ? "hl" : ""}>OPPO / 一加 / 真我：开发者选项最底部「禁止权限监控」打开</li>
        <li className={/vivo|iqoo/.test(b) ? "hl" : ""}>vivo / iQOO：有「USB 模拟点击」或「USB 调试（安全设置）」就打开</li>
        <li className={/huawei|honor/.test(b) ? "hl" : ""}>华为 / 荣耀：「仅充电模式下允许 ADB 调试」打开，「监控 ADB 安装应用」关闭</li>
        <li>三星、Pixel 一般不需要额外设置</li>
      </ul>)}
      {sec("screen", "④ 连上了但没有画面", <ol>
        <li>先点「开始排查」，看卡在哪一步</li>
        <li>解锁手机屏幕；有的手机锁屏时不让录屏</li>
        <li>关掉手机上正在用的录屏、投屏类应用</li>
        <li>同一部手机只在 Loop 里加一次：USB 和无线同时连着会被当成两部，各开一路画面</li>
        <li>画面卡住：点画面上的「重连」；还不行就重启手机</li>
      </ol>)}
      {sec("log", "⑤ 还是不行", <div>
        <p>把日志发给我们：日志在 <span className="mono">~/.loop/logs/loop.log</span>（Windows 是用户目录下的 <span className="mono">.loop\logs</span>）。</p>
        <button className="btn sm" onClick={() => loop.openLogs().catch(() => {})}>打开日志文件夹</button>
      </div>)}
    </div>
  );
}
