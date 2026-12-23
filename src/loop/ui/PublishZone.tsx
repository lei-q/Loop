/// <reference lib="es2021.intl" />
import { useState } from "react";
import { getAllCountries } from "countries-and-timezones";
import { loop, type AccountView } from "../api";
import type { Ctx } from "../LoopApp";
import { Sheet } from "./Sheet";
import { Icon } from "./icons";

const names = new Intl.DisplayNames("zh-CN", { type: "region" });
const countries = Object.values(getAllCountries()).map(c => ({
  ...c, label: names.of(c.id) || c.name,
})).sort((a, b) => a.label.localeCompare(b.label, "zh-CN"));

// Put familiar city names first in countries with many time zones.
const cities: Record<string, string> = {
  "Asia/Shanghai": "北京、上海", "Asia/Urumqi": "乌鲁木齐",
  "America/New_York": "纽约", "America/Los_Angeles": "洛杉矶", "America/Chicago": "芝加哥",
  "America/Denver": "丹佛", "America/Phoenix": "凤凰城", "Pacific/Honolulu": "檀香山",
  "America/Toronto": "多伦多", "America/Vancouver": "温哥华", "America/Mexico_City": "墨西哥城",
  "Australia/Sydney": "悉尼", "Australia/Melbourne": "墨尔本", "Australia/Perth": "珀斯",
  "Europe/Moscow": "莫斯科", "Asia/Jakarta": "雅加达", "America/Sao_Paulo": "圣保罗",
};
const priority = Object.keys(cities);
const rank = (zone: string) => cities[zone] ? priority.indexOf(zone) : priority.length;
function zoneLabel(zone: string) {
  try {
    const parts = new Intl.DateTimeFormat("zh-CN", { timeZone: zone, timeZoneName: "long" }).formatToParts();
    const name = parts.find(p => p.type === "timeZoneName")?.value || zone;
    return cities[zone] ? cities[zone] + " · " + name : name;
  } catch { return null; }
}

type Props = { a: AccountView; ctx: Ctx };

export function PublishZone({ a, ctx }: Props) {
  const [open, setOpen] = useState(false);
  const phoneZone = ctx.phones.find(p => p.id === a.phoneId)?.timezone;
  return <>
    <div className="row2 account-zone">
      <small>国家 / 地区</small>
      <span>{countries.find(c => c.id === a.country)?.label || "跟随手机"} · {a.publishZone || phoneZone || "时区未设置"}</span>
      <span className="sp"/>
      <button className="plain" onClick={() => setOpen(true)}>设置发布时区</button>
    </div>
    {open && <ZoneSheet a={a} ctx={ctx} phoneZone={phoneZone} close={() => setOpen(false)}/>}
  </>;
}

function ZoneSheet({ a, ctx, phoneZone, close }: Props & { phoneZone?: string; close: () => void }) {
  const [country, pick] = useState(a.country || "");
  const [zone, setZone] = useState(a.country ? a.publishZone || "" : "");
  const [query, search] = useState("");
  const [saving, setSaving] = useState(false);
  const selected = countries.find(c => c.id === country);
  const visible = countries.filter(c => [c.label, c.name, c.id].some(v => v.toLowerCase().includes(query.trim().toLowerCase())));
  const save = async () => {
    setSaving(true);
    try {
      await loop.setPublishZone(a.id, country, zone);
      ctx.refresh();
      ctx.toast("已保存发布时区");
      close();
    } catch (e) { ctx.toast(String(e), true); setSaving(false); }
  };
  return <Sheet icon={<Icon name="clock"/>} title="设置发布时区" width={610} onClose={close}
    sub={a.handle + " · 仅用于新建排期，已提交的任务不变"}
    foot={<><span className="nt">{selected?.label || "跟随手机"} · {zone || (country ? "请选择时区" : phoneZone)}</span>
      <span className="sp"/><button className="btn" onClick={close}>取消</button>
      <button className="btn pri" disabled={saving || (!!country && (!zone || !zoneLabel(zone)))} onClick={save}>保存</button></>}>
    <input className="zone-search" aria-label="搜索国家或地区" placeholder="搜索国家或地区，如美国、US" value={query} onChange={e => search(e.target.value)}/>
    <div className="zone-choices">
      <div><h4>国家 / 地区</h4>
        <div className="zone-list">
          {!query && <button aria-pressed={!country} onClick={() => {pick(""); setZone("");}}>跟随手机</button>}
          {visible.map(c => <button key={c.id} aria-pressed={country === c.id} onClick={() => {
            pick(c.id);
            setZone(c.timezones.length === 1 ? c.timezones[0] : "");
          }}>{c.label}</button>)}
          {!visible.length && <small>没有匹配的国家或地区</small>}
        </div>
      </div>
      <div><h4>发布时区</h4>
        <div className="zone-list" key={country}>
          {selected ? selected.timezones.slice().sort((a,b) => rank(a) - rank(b)).map(z => {
            const label = zoneLabel(z);
            return <button key={z} disabled={!label} aria-pressed={zone === z} onClick={() => setZone(z)}>
              {label ?? "系统暂不支持"}<small>{z}</small>
            </button>;
          }) : <span>{phoneZone || "请先选择国家或地区"}</span>}
        </div>
      </div>
    </div>
  </Sheet>;
}
