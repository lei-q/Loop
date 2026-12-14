import { useEffect, useState } from "react";
import { loop } from "../../api";
import { AdbCard } from "../../ui/Adb";
import { SectionHead } from "../../ui/kit";
import type { Ctx } from "../../LoopApp";
import { getTransport, tauriTransport } from "../../transport";
import { PhoneEngineCard } from "./PhoneEngineCard";

/** 环境与云机: adb for real phones, and the cloud-phone keys (vmaos). */
export function Env({ ctx }: { ctx: Ctx }) {
  const [path, setPath] = useState("~/.loop/settings.json");
  useEffect(() => { loop.settings().then((s) => setPath(s.path)).catch(() => {}); }, []);
  const [cloud, setCloud] = useState<{ configured: boolean; accessKey: string } | null>(null);
  const [ak, setAk] = useState("");
  const [sk, setSk] = useState("");
  useEffect(() => { loop.cloudStatus().then(setCloud).catch(() => {}); }, []);
  return (
    <>
      <SectionHead title="环境与云机" sub="手机连接、任务引擎与云机账号" />
      {getTransport() === tauriTransport && <PhoneEngineCard toast={ctx.toast} />}
      <div className="set-grid">
        <AdbCard onOpen={() => ctx.adb()} />
      <div className="card set-card">
        <h4 className="h4">云机（vmaos）<span className="dim" style={{ fontSize: 12, fontWeight: 400, marginLeft: 8 }}>选填 · 只有用云手机才需要</span></h4>
        <div className="dim" style={{ fontSize: 12.5, lineHeight: 1.7, marginBottom: 10 }}>用自己的手机（USB / 无线）可以跳过这一项。云机是放在云端的远程手机：这里填一次账号的 AK / SK，之后在「手机 → 添加一部手机 → 云机」里只填云机编号，Loop 就用这组密钥替你连上它。</div>
        <div className="row2" style={{ marginBottom: 10 }}>
          <span className={cloud?.configured ? "up" : "dim"}>{cloud?.configured ? `已配置 · AK ${cloud.accessKey}` : "还没配置"}</span>
        </div>
        <div className="form" style={{ gridTemplateColumns: "1fr 1fr auto", alignItems: "end", display: "grid", gap: 10 }}>
          <label>Access Key（AK）<input value={ak} onChange={(e) => setAk(e.target.value)} placeholder={cloud?.configured ? "不改就留空" : "AK"} /></label>
          <label>Secret Key（SK）<input type="password" value={sk} onChange={(e) => setSk(e.target.value)} placeholder="43 位" /></label>
          <button className="btn" disabled={!ak.trim() || !sk.trim()} onClick={async () => {
            try { await loop.setCloudKeys(ak, sk); setAk(""); setSk(""); setCloud(await loop.cloudStatus()); ctx.toast("已保存 · 只存在这台电脑上"); }
            catch (e) { ctx.toast(String(e), true); }
          }}>保存</button>
        </div>
        <div className="src">AK / SK 只保存在这台电脑的 {path} 里，由 Loop 后台签名取连接票据；界面里拿到的只有一次性票据。保存后到「手机 → 添加一部手机 → 云机」添加。</div>
      </div>
      </div>
    </>
  );
}
