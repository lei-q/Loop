import { PlatformPicker, platformName } from "../ui/Platform";
import { useEffect, useRef, useState } from "react";
import { loop } from "../api";
import type { Ctx } from "../LoopApp";
import { Dropdown } from "../ui/Dropdown";
import { AdbInline } from "../ui/Adb";
import { AddPhoneForm } from "../ui/AddSheets";
import { Manual } from "../ui/Diagnose";

type Way = "usb" | "wifi" | "cloud";
const WAYS: [Way, string, string][] = [
  ["usb", "USB 线", "手机用数据线插在这台电脑上"],
  ["wifi", "同一个 Wi‑Fi", "手机和电脑连同一个 Wi‑Fi，或填云手机平台给的 adb 地址"],
  ["cloud", "云手机（vmaos）", "用 vmaos 平台上的云手机，不需要实体手机"],
];

/**
 * 首次使用 (MVP flow 1): 连上一部手机（USB / Wi‑Fi / 云手机，都在这一页）→ 在手机上登录社媒账号
 * → 告诉 Loop 你是谁. Phones come from `ctx.phones`; a phone added here is picked right away.
 */
export function FirstRun({ ctx }: { ctx: Ctx }) {
  const [way, setWay] = useState<Way>("usb");
  const [phone, setPhone] = useState(ctx.phones[0]?.id ?? "");
  const [platform, setPlatform] = useState("xhs");
  const [handle, setHandle] = useState("");
  const [persona, setPersona] = useState("");
  const [voice, setVoice] = useState("");
  const [rules, setRules] = useState("");
  const [busy, setBusy] = useState(false);
  const [changePhone, setChangePhone] = useState(false);
  const [review, setReview] = useState(false);
  const p = ctx.phones.find((x) => x.id === phone);
  // Phones that show up later (added in another window, or the list was still loading) get picked too.
  const picked = useRef(!!phone);
  useEffect(() => {
    if (!picked.current && ctx.phones[0]) { setPhone(ctx.phones[0].id); picked.current = true; }
  }, [ctx.phones]);
  const use = (id: string) => {
    if (phone !== id) { setPlatform("xhs"); setHandle(""); setPersona(""); setVoice(""); setRules(""); }
    setPhone(id); picked.current = true; setChangePhone(false); setReview(false);
  };
  const step = !p || changePhone ? 1 : review ? 3 : 2;

  const why = busy ? null
    : !phone ? (ctx.phones.length ? "先在第 1 步选一部手机" : "先在第 1 步连上一部手机")
    : !p ? "手机列表刷新中…"
    : !platform ? "请选择平台"
    : !handle.trim() ? "在第 2 步填上账号名"
    : null;
  const go = async () => {
    if (!p) return;
    setBusy(true);
    try {
      // 云机使用稳定的手机 ID，而不是临时隧道地址。
      const id = await loop.addAccount(p.id, p.region, handle.trim(), persona || handle, voice, rules.split(/[;；]/).map((x) => x.trim()).filter(Boolean), platform);
      ctx.toast(platform !== "xhs" ? "账号已添加，可在分发空间选择" : "好了 · Loop 开始干活，回复会先给你看");
      ctx.refresh();
      ctx.go({ page: "acct", id });
    } catch (e) {
      ctx.toast(String(e), true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="first first-workspace">
      <div className="first-hero">
        <div className="op-heading"><span className="eyebrow">首次接入 · {step} / 3</span><span className="sp"/>
          <button className="btn sm gh" onClick={()=>ctx.go({page:"chat"})}>先和 Loop 聊聊 </button></div>
        <h1>{["连接一部手机","接入社媒账号","确认托管安排"][step-1]}</h1>
        <div className="first-progress"><i style={{width:step*100/3+"%"}}/></div>
      </div>
      {step === 1 && <>
      {!!ctx.phones.length && <div className="fr-pick">
        <Dropdown value={phone} onChange={use} placeholder="选择已有手机"
          items={ctx.phones.map(x=>({value:x.id,label:x.name,note:x.model??x.id}))}/>
        {p && <button className="btn" onClick={()=>use(p.id)}>使用这部手机</button>}
      </div>}
      <div className="card fr-s1">
        <div className="fr-h">
          <div className="n">1</div><b>连上一部手机</b>
          <span className="dim" style={{ fontSize: 12 }}>任选一种连接方式</span>
          <span style={{ flex: 1 }} />
          {ctx.phones.length > 0 && <span className="up" style={{ fontSize: 12 }}>已有 {ctx.phones.length} 部手机</span>}
        </div>
        <AdbInline onOpen={ctx.adb} />
        <div className="tabs fr-tabs">
          {WAYS.map(([k, t]) => <button key={k} className={way === k ? "on" : ""} onClick={() => setWay(k)}>{t}</button>)}
        </div>
        <div className="fr-way dim">{WAYS.find((w) => w[0] === way)![2]}</div>
        {way === "usb" && (
          <div className="fr-usb">
            <Manual only={["usb", "brand"]} />
          </div>
        )}
        {way === "wifi" && <Manual only={["wifi"]} />}
        {/* Only the open way's form is mounted: its device list polls adb every 3 s. */}
        <AddPhoneForm key={way} ctx={ctx} kind={way} compact onAdded={use} onPick={use} />
      </div></>}
      {p && step !== 1 && <div className="card fr-s1">
        <div className="op-heading"><b>{p.name}</b><span className="dim">{p.region==="cn"?"国内":"海外"}</span>
          <span className="sp"/><button className="plain" disabled={busy} onClick={()=>setChangePhone(true)}>更换手机</button></div>
        {step===2 ? <>
          <div className="op-heading">在手机上登录，确认平台和账号名。<span className="sp"/>
            <button className="btn sm" onClick={()=>ctx.pip(p.id)}>打开手机画面</button>
          </div>
          <PlatformPicker key={phone} phone={phone} value={platform} change={setPlatform}/>
          <input value={handle} onChange={e=>setHandle(e.target.value)} placeholder="@你的账号"/>
          <button className="btn pri" disabled={!!why} onClick={()=>setReview(true)}>下一步</button>
        </> : <>
          <b>{platformName(platform)} · {handle.trim()}</b>
          <p>{platform==="xhs" ? "每天 07:20 晨检，07:30 和 19:30 读取数据。每两小时查看评论，回复先交给你审核。首次采集完成后可在账号页查看结果。" : "仅绑定账号，方便在分发空间选择。不会自动开启巡检和评论回复。"}</p>
          <details><summary>人设与回复偏好（选填）</summary><div className="form">
            <input value={persona} onChange={e=>setPersona(e.target.value)} placeholder="人设名字"/>
            <input value={voice} onChange={e=>setVoice(e.target.value)} placeholder="一句话性格"/>
            <input value={rules} onChange={e=>setRules(e.target.value)} placeholder="底线，用；分开"/>
          </div></details>
          <div className="op-heading"><button className="btn" disabled={busy} onClick={()=>setReview(false)}>上一步</button>
            <span className="sp"/><button className="btn pri" disabled={!!why || busy} onClick={go}>{busy?"接入中…":"确认接入"}</button>
          </div>
        </>}
      </div>}
    </div>
  );
}
