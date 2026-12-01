import { remote, type RemoteStatus } from "../remote";

export function Me({ status, link, onForgot }: { status: RemoteStatus; link: { text: string; tone: string }; onForgot: () => void }) {
  return (
    <div className="m-page">
      <h3 className="m-h">我的</h3>
      <div className="m-card">
        <div className="m-note dim">连着的电脑</div>
        <div className="m-title">{status.hostName ?? "—"}</div>
        <div className={`m-note ${link.tone === "ok" ? "up" : "warn"}`}>{link.text}</div>
      </div>
      <div className="m-card">
        <div className="m-note dim">这部手机</div>
        <div className="m-title">{status.name ?? "—"}</div>
        <div className="m-note dim">需要确认的操作（发送、付款类）现在用软件密钥签名，还没接 Face ID / 指纹。</div>
      </div>
      <button className="m-btn danger" onClick={async () => {
        if (!confirm(`忘掉「${status.hostName ?? "这台电脑"}」？之后要重新配对。电脑那边的手机列表里也要手动移除这部手机。`)) return;
        await remote.forget(); onForgot();
      }}>忘掉这台电脑</button>
    </div>
  );
}
