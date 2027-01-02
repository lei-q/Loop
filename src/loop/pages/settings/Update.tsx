import { ago, loop } from "../../api";
import { UpdateProgress, useUpdate } from "../../ui/Update";
import { SectionHead } from "../../ui/kit";
import type { Ctx } from "../../LoopApp";
import { UserError } from "../../ui/developerMode";

const PH: Record<string, string> = { idle: "", checking: "检查中…", latest: "已是最新版本", available: "有新版本", downloading: "下载中", ready: "已下载，空闲时安装", installing: "安装中", error: "检查失败" };

/** 更新: current version, check now. */
export function Update({ ctx }: { ctx: Ctx }) {
  const [upd, setUpd] = useUpdate();
  return (
    <>
      <SectionHead title="更新" sub="每天自动检查两次" />
      <div className="card set-card">
        <h4 className="h4">更新</h4>
        <div className="row2">
          <span>当前版本 <span className="mono">{upd?.current ?? "—"}</span></span>
          <span className="dim" style={{ fontSize: 12 }}>
            {upd ? PH[upd.phase] : ""}{upd?.phase === "available" || upd?.phase === "ready" ? ` ${upd.version}` : ""}
            {upd?.checkedAt ? ` · ${ago(upd.checkedAt)}检查` : ""}
            {upd?.phase === "error" && upd.error ? <> · <UserError error={upd.error} /></> : ""}
          </span>
          <span style={{ flex: 1 }} />
          <button className="btn" disabled={upd?.phase === "checking" || upd?.phase === "downloading" || upd?.phase === "installing"} onClick={async () => {
            try { const s = await loop.updateCheck(); setUpd(s); if (s.phase === "latest") ctx.toast("已是最新版本"); }
            catch (e) { ctx.toast(String(e), true); }
          }}>检查更新</button>
        </div>
        {upd?.phase === "downloading" && <UpdateProgress s={upd} />}
        <div className="src">每天自动检查两次。确认后在后台下载，等手机都空闲时安装并重启。</div>
      </div>
    </>
  );
}
