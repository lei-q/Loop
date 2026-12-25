import {browserTime,sampleMetrics,type Binding} from "../browser";

export function BrowserMetrics({binding:b,showName=false}:{binding:Binding;showName?:boolean}) {
  const [latest,...older]=b.samples;
  if(!latest)return null;
  return <section className="web-metrics" aria-label={"浏览器数据 · "+b.identity}>
    <header>
      <strong>{showName?b.handle+" · "+b.identity:"浏览器数据"}</strong>
      <small>{latest.scope} · {latest.automatic?"自动采集":"手动核对"} {browserTime(latest.at)}</small>
    </header>
    <dl>{sampleMetrics(latest).map(([k,v])=><div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
    {!!older.length&&<details>
      <summary>查看历史记录（{older.length}）</summary>
      {older.map((s,i)=><div key={i}><small>{browserTime(s.at)} · {s.scope}</small>
        <div>{sampleMetrics(s).map(([k,v])=>k+" "+v).join("　")}</div></div>)}
    </details>}
  </section>
}
