import { useEffect, useState } from "react";
import { loop } from "../api";
import type { Ctx } from "../LoopApp";
import { Dropdown } from "../ui/Dropdown";

/** 首次使用 (MVP flow 1): 选区域 → 登录账号 → 告诉 Loop 想要什么. */
export function FirstRun({ ctx }: { ctx: Ctx }) {
  const [devices, setDevices] = useState<{ serial: string; online: boolean; model: string | null }[]>([]);
  const [serial, setSerial] = useState("");
  const [region, setRegion] = useState("cn");
  const [handle, setHandle] = useState("");
  const [persona, setPersona] = useState("");
  const [voice, setVoice] = useState("");
  const [rules, setRules] = useState("");
  useEffect(() => { loop.listDevices().then((d) => { setDevices(d.filter((x) => x.online)); if (!serial && d[0]) setSerial(d.find((x) => x.online)?.serial ?? ""); }); }, []);
  const go = async () => {
    try {
      const id = await loop.addAccount(serial, region, handle, persona || handle, voice, rules.split(/[;；]/).map((x) => x.trim()).filter(Boolean));
      ctx.toast("好了 · Loop 开始干活，回复会先给你看");
      ctx.refresh();
      ctx.go({ page: "acct", id });
    } catch (e) { ctx.toast(String(e), true); }
  };
  return (
    <div className="first">
      <p className="lead">一部在线的手机，以你的身份替你回评论、发内容、养号、读数据。你每天看一次，处理几件需要你的事。</p>
      <div className="steps3">
        <div className="card"><div className="n">1</div><b>选手机和区域</b>
          <div className="form" style={{ marginTop: 10 }}>
            <Dropdown value={serial} onChange={setSerial} placeholder="先连上一部手机" items={devices.map((d) => ({ value: d.serial, label: d.model ?? d.serial, note: d.model ? d.serial : undefined }))} />
            <div className="seg"><button className={region === "cn" ? "on" : ""} onClick={() => setRegion("cn")}>国内</button><button className={region === "gl" ? "on" : ""} onClick={() => setRegion("gl")}>海外</button></div>
            <span className="dim" style={{ fontSize: 11 }}>区域选定后不能改</span>
          </div>
        </div>
        <div className="card"><div className="n">2</div><b>在手机上登录小红书</b>
          <div className="form" style={{ marginTop: 10 }}>
            <span className="dim" style={{ fontSize: 12 }}>在手机上登录好后，填上账号名</span>
            <input value={handle} onChange={(e) => setHandle(e.target.value)} placeholder="@你的账号" />
          </div>
        </div>
        <div className="card"><div className="n">3</div><b>告诉 Loop 你是谁</b>
          <div className="form" style={{ marginTop: 10 }}>
            <input value={persona} onChange={(e) => setPersona(e.target.value)} placeholder="人设名字" />
            <input value={voice} onChange={(e) => setVoice(e.target.value)} placeholder="一句话性格" />
            <input value={rules} onChange={(e) => setRules(e.target.value)} placeholder="底线，用；分开" />
          </div>
        </div>
      </div>
      <button className="btn pri" disabled={!serial || !handle.trim()} onClick={go}>开始</button>
      <button className="btn gh" style={{ marginLeft: 8 }} onClick={ctx.addPhone}>手机不在列表里？用地址添加</button>
      <span className="dim" style={{ marginLeft: 12, fontSize: 12 }}>默认：每天 07:20 晨检，07:30 / 19:30 读数据，每 2 小时回评论（每条先给我看）</span>
    </div>
  );
}
