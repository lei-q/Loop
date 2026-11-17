import { useEffect, useState } from "react";
import { loop } from "../api";
import type { Ctx } from "../LoopApp";

const CAPS: Record<string, string> = { locate: "看屏幕", reply: "写回复", caption: "写文案", explore: "探索新技能", summary: "每日总结", chat: "对话" };

/** 设置: model routes and usage, theme lives in the title bar. Keys stay in .env. */
export function Settings({ ctx }: { ctx: Ctx }) {
  const [u, setU] = useState<any>(null);
  const load = () => loop.usage().then(setU).catch((e) => ctx.toast(String(e), true));
  useEffect(() => { load(); }, []);
  return (
    <div className="page" style={{ maxWidth: 900 }}>
      <h1 className="h1" style={{ fontSize: 22, marginBottom: 18 }}>设置</h1>
      <div className="kpis" style={{ marginBottom: 18 }}>
        <div className="card kpi"><div className="v">¥{(u?.today?.costCny ?? 0).toFixed(3)}</div><div className="l">今天模型花费 · {u?.today?.calls ?? 0} 次</div></div>
        <div className="card kpi"><div className="v">¥{(u?.month?.costCny ?? 0).toFixed(2)}</div><div className="l">近 30 天</div></div>
        <div className="card kpi"><div className="v">{u?.agentRunning ? "运行中" : "未启动"}</div><div className="l">模型进程</div></div>
      </div>
      <div className="card" style={{ padding: "14px 16px" }}>
        <h4 className="h4">用哪个模型</h4>
        <div className="log">
          {u?.routes && Object.entries(CAPS).map(([k, l]) => {
            const r = u.routes[k];
            return r ? (
              <div key={k} className="r" style={{ gridTemplateColumns: "100px 1fr 120px auto" }}>
                <span>{l}</span><span className="mono dim">{r.provider}:{r.model}</span>
                <span className="dim mono" style={{ fontSize: 11 }}>¥{r.price?.input}/{r.price?.output} 每百万</span>
                <span className={r.configured ? "up" : "down"}>{r.configured ? "已配置" : "缺 Key"}</span>
              </div>
            ) : null;
          })}
          {!u?.routes && <div className="dim">模型进程没有启动，看不到配置</div>}
        </div>
        <div className="src">Key 和模型写在 {u?.envPath ?? ".env"}，改完点「重新加载」</div>
        <div style={{ marginTop: 10 }}><button className="btn" onClick={async () => { const ok = await loop.restartAgent(); ctx.toast(ok ? "模型进程已重新加载" : "模型进程没起来，看看 .env", !ok); load(); }}>重新加载</button></div>
      </div>
      <div className="card" style={{ padding: "14px 16px", marginTop: 14 }}>
        <h4 className="h4">开发者</h4>
        <div className="row2"><button className="btn" onClick={() => { localStorage.setItem("loop-dev", "1"); location.reload(); }}>打开群控与调试页</button><span className="dim" style={{ fontSize: 12 }}>旧的网格墙、Observe、批量操作</span></div>
      </div>
    </div>
  );
}
