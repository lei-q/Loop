import { useEffect, useState } from "react";
import { type BoundariesView, loop } from "../../api";
import { SectionHead, Tag } from "../../ui/kit";
import { Charters } from "./Charters";
import type { Ctx } from "../../LoopApp";

/**
 * 边界: what Loop never does, whatever a skill, a setting, a memory or the model says. The built-in ones are read-only on purpose:
 * they are read out of the code that enforces them (the gateway's words from Rust, the model process's own guards from it), so
 * they cannot drift. Below them, 我的公约: the rules the user writes themself, which the code also enforces.
 */
export function Boundaries({ ctx }: { ctx: Ctx }) {
  const [data, setData] = useState<BoundariesView | null>(null);
  const [custom, setCustom] = useState(false);
  useEffect(() => { loop.boundaries().then(setData).catch((e) => ctx.toast(String(e), true)); }, []);
  return (
    <>
      <SectionHead title="自动执行与授权" sub="内置规则始终生效。你也可以在「我的公约」中添加限制。">
        <div className="seg">
          <button className={!custom ? "on" : ""} aria-pressed={!custom} onClick={() => setCustom(false)}>内置规则</button>
          <button className={custom ? "on" : ""} aria-pressed={custom} onClick={() => setCustom(true)}>我的公约</button>
        </div>
      </SectionHead>
      <div className="boundary-grid" hidden={custom}>
      {!data && <div className="dim">读取中…</div>}
      {data && !data.modelSide && <div className="card set-card dim">模型进程还没起来，下面少了关于回复、承诺和「读过别人写的内容之后」的几项，过一会儿再打开这一页。</div>}
      {data?.groups.map((g) => {
        const short = g.items.every((x) => [...x].length <= 6);
        return (
          <div key={g.id} className="card set-card">
            <h4 className="h4">{g.title}</h4>
            <div className="bd-sum">{g.summary}</div>
            {short ? (
              <div className="bd-items">{g.items.map((x) => <Tag key={x}>{x}</Tag>)}</div>
            ) : (
              <ul className="bd-list">{g.items.map((x) => <li key={x}>{x}</li>)}</ul>
            )}
            <div className="src">{g.enforcedAt}</div>
          </div>
        );
      })}
      </div>
      <div hidden={!custom}><Charters ctx={ctx} /></div>
    </>
  );
}
