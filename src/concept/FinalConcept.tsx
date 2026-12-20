import { useState } from "react";
import { Logo } from "../loop/ui/Logo";
import "./finalConcept.css";

type Scene = "rest" | "moving" | "result";

function Avatar({ tone, label }: { tone: string; label: string }) {
  return <span className={`avatar ${tone}`}>{label}</span>;
}

export default function FinalConcept() {
  const [scene, setScene] = useState<Scene>("rest");
  const advance = () => setScene(scene === "rest" ? "moving" : scene === "moving" ? "result" : "rest");
  const copy = scene === "rest"
    ? { kicker: "LOOP / 运营中的一天", title: "今天，交给我来安排。", sub: "你只需要保留判断，其他事情会自己找到位置。" }
    : scene === "moving"
      ? { kicker: "LOOP / 正在推进", title: "我已经安排好了。", sub: "账号、素材和下一步，正在同一条线上往前走。" }
      : { kicker: "LOOP / 一个小进展", title: "结果已经回来。", sub: "这一次的工作被整理成了可以继续使用的成果。" };

  return (
    <main className={`final-concept scene-${scene}`}>
      <div className="paper-grain" />
      <div className="wash wash-mint" /><div className="wash wash-apricot" />
      <header className="product-bar">
        <button className="wordmark" onClick={() => setScene("rest")} aria-label="回到 LOOP"><Logo size={24} /><strong>LOOP</strong></button>
        <div className="product-context"><span className="context-dot" /> 北京　12 月 20 日　周五</div>
        <div className="product-tools"><button>⌘ K</button><button className="cockpit">进入驾驶舱 <b>↗</b></button></div>
      </header>
      <section className="hero-stage">
        <div className="hero-copy"><span className="kicker"><i /> {copy.kicker}</span><h1>{copy.title}</h1><p>{copy.sub}</p><div className="hero-byline"><span>THE OPERATING PARTNER</span><em>一切尽在掌控</em></div></div>
        <div className="orbit-scene" aria-label="LOOP 核心状态">
          <div className="scene-shadow" /><div className="scene-orbit orbit-a" /><div className="scene-orbit orbit-b" />
          <div className="orbit-tag tag-top"><span className="tag-dot mint" /> 3 个账号在线</div>
          <div className="orbit-tag tag-right"><span className="tag-dot orange" /> {scene === "rest" ? "等待你的意图" : scene === "moving" ? "正在执行" : "已整理完成"}</div>
          <button className="logo-object" onClick={advance} aria-label="推进 LOOP 状态"><span className="object-surface" /><Logo size={154} color="#f5f1e9" /><span className="object-caption">{scene === "rest" ? "LOOP" : scene === "moving" ? "MOVING" : "READY"}</span><span className="object-signal"><i /> {scene === "rest" ? "你的运营伙伴" : scene === "moving" ? "正在为你工作" : "结果已经回来"}</span></button>
          <div className="orbit-caption">点击核心，看看 LOOP 如何推进一件事</div>
        </div>
        <article className="account-card card-left"><div className="card-heading"><span>正在轨道上</span><small>03 ACCOUNTS</small></div><div className="account-row"><Avatar tone="coral" label="猫" /><div><strong>@猫与书房</strong><small>春季内容 · 正在整理</small></div><b>↗</b></div><div className="account-row"><Avatar tone="violet" label="鹿" /><div><strong>@小鹿的厨房</strong><small>{scene === "moving" ? "回复语气 · 已准备" : "下午 16:00 · 有安排"}</small></div><b>↗</b></div><div className="account-row muted-row"><Avatar tone="green" label="树" /><div><strong>@树语</strong><small>安静运行中</small></div><b>·</b></div></article>
        <article className="decision-card card-right"><div className="card-heading"><span>一个需要你决定的瞬间</span><small>NOW / 01</small></div><div className="decision-number">{scene === "result" ? "24" : "02"}</div><h2>{scene === "result" ? "件事情已经完成" : "件事情等你看一眼"}</h2><p>{scene === "result" ? "其中 3 件已经沉淀为可复用流程。" : "LOOP 已经把复杂的部分整理好了。"}</p><button className="decision-action" onClick={advance}>{scene === "rest" ? "查看这一件事" : scene === "moving" ? "看一眼过程" : "生成战果海报"}<b>↗</b></button></article>
        <div className="metric-strip"><span><b>24</b> 件已完成</span><i /><span><b>12</b> 个素材正在被整理</span><i /><span><b>01</b> 个结果稍后回来</span></div>
      </section>
      <footer className="command-area"><div className="command-bar"><button className="command-plus">＋</button><span>{scene === "rest" ? "告诉 LOOP 你想要的结果" : scene === "moving" ? "LOOP 正在工作，你可以继续交代别的事" : "把这次成果分享出去"}</span><button className="command-send" onClick={advance}>↗</button></div><div className="command-hints"><span>拖入素材　·　按住说话　·　或者直接输入</span><span>LOOP / 一切尽在掌控</span></div></footer>
    </main>
  );
}
