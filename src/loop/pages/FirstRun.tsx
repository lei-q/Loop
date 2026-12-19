import { SmaEnvCard } from "../ui/SmaEnv";
import { PlatformPicker } from "../ui/Platform";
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
  const p = ctx.phones.find((x) => x.id === phone);
  // Phones that show up later (added in another window, or the list was still loading) get picked too.
  const picked = useRef(!!phone);
  useEffect(() => {
    if (!picked.current && ctx.phones[0]) { setPhone(ctx.phones[0].id); picked.current = true; }
  }, [ctx.phones]);
  useEffect(() => { if (p?.persona && !persona) setPersona(p.persona); }, [p?.id]);
  const use = (id: string) => { if (phone !== id) setPlatform("xhs"); setPhone(id); picked.current = true; };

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
      ctx.toast(platform !== "xhs" ? "账号已添加，可在发帖空间选择" : "好了 · Loop 开始干活，回复会先给你看");
      ctx.refresh();
      ctx.go({ page: "acct", id });
    } catch (e) {
      ctx.toast(String(e), true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="first">
      <p className="lead">一部在线的手机，以你的身份替你回评论、发内容、养号、读数据。你每天看一次，处理几件需要你的事。</p>

      <div className="card fr-s1">
        <div className="fr-h">
          <div className="n">1</div><b>连上一部手机</b>
          <span className="dim" style={{ fontSize: 12 }}>三种方式选一种；连上后就在下面选它</span>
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
            <ol className="fr-short">
              <li>手机「设置 → 关于手机」连续点「版本号」7 次，打开开发者选项</li>
              <li>「开发者选项」里打开「USB 调试」</li>
              <li>用能传数据的线插电脑，手机弹出「允许 USB 调试吗？」时点「允许」</li>
            </ol>
            <Manual only={["usb", "brand"]} />
          </div>
        )}
        {way === "wifi" && <Manual only={["wifi"]} />}
        {/* Only the open way's form is mounted: its device list polls adb every 3 s. */}
        <AddPhoneForm key={way} ctx={ctx} kind={way} compact onAdded={use} onPick={use} />
        <SmaEnvCard ctx={ctx} inline />
        <div className="fr-pick">
          <span className="lab">用哪部手机</span>
          <Dropdown
            value={phone}
            onChange={use}
            placeholder={ctx.phones.length ? "选一部手机" : "还没有手机：用上面任一种方式连上"}
            empty="还没有手机。用上面的 USB 线、同一个 Wi‑Fi 或云手机连上一部，它会自动出现在这里"
            items={ctx.phones.map((x) => ({
              value: x.id, label: x.name, tag: x.region === "cn" ? "国内" : "海外",
              note: x.cloud ? `云手机 ${x.cloud}` : x.model ? `${x.model} · ${x.serial}` : x.serial,
            }))}
          />
        </div>
      </div>

      <div className="fr-23">
        <div className="card"><div className="n">2</div><b>在手机上登录社媒账号</b>
          <div className="form" style={{ marginTop: 10 }}>
            <span className="dim" style={{ fontSize: 12 }}>在手机上登录好后，填上账号名{p ? "" : "（先完成第 1 步）"}</span>
            {p && <button className="btn sm" style={{ justifySelf: "start" }} onClick={() => ctx.pip(p.id)}>打开手机画面</button>}
            <PlatformPicker key={phone} phone={phone} value={platform} change={setPlatform} />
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

      <div className="fr-go">
        <button className="btn pri" disabled={!!why || busy} onClick={go}>{busy ? "开始中…" : "开始"}</button>
        {why ? <span className="why">还不能开始：{why}</span> : <span className="dim" style={{ fontSize: 12 }}>{platform === "xhs" ? "默认：每天 07:20 晨检，07:30 / 19:30 读数据，每 2 小时回评论（每条先给我看）" : "仅绑定账号，不开启小红书专属流程"}</span>}
      </div>
    </div>
  );
}
