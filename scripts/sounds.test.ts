import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { choose, cues, durations, ids, preferences, type Signal } from "../src/loop/sounds/catalog";
import { createAlerts } from "../src/loop/sounds/events";
import type { PhoneTask, DeviceEvent } from "../src/loop/api";

test("approved scene defaults and packaged audio", () => {
  const p = preferences();
  expect(ids).toHaveLength(16);
  expect(ids.filter(i=>!p.sounds[i].enabled)).toEqual(["start","connect","recover","material"]);
  expect(new Set(ids.map(i=>p.sounds[i].cue)).size).toBe(9);
  expect(p.sounds.reply.cue).toBe("bloom");
  for (const cue of cues) {
    const wav = readFileSync("public/sounds/" + cue + ".wav");
    expect(wav.toString("ascii",0,4)).toBe("RIFF");
    expect(wav.readUInt32LE(24)).toBe(44100);
    expect(Math.round(wav.readUInt32LE(40) / 88.2)).toBe(durations[cue]);
    expect(wav.slice(44).some(n=>n!==0)).toBe(true);
  }
});

test("local preferences validate individual fields and tolerate upgrades", () => {
  expect(preferences("{")).toEqual(preferences());
  const p = preferences(JSON.stringify({volume:101, enabled:false, sounds:{reply:{cue:"../bad"},done:{cue:"ding",enabled:false}}}));
  expect(p.volume).toBe(100);
  expect(p.sounds.reply).toEqual({cue:"bloom",enabled:true});
  expect(p.sounds.done).toEqual({cue:"ding",enabled:false});
  expect(preferences(JSON.stringify(p))).toEqual(p);
});

test("coincident completions, priority, opt-outs and master mute", () => {
  const p = preferences();
  const group:Signal[] = Array.from({length:20}, (_,i)=>({id:"run"+i,scene:"done"}));
  expect(choose(group,p)?.scene).toBe("batch");
  expect(choose([group[0],group[0]],p)?.scene).toBe("done");
  p.sounds.batch.enabled=false;
  expect(choose(group,p)).toBeUndefined();
  const queue:Signal[]=[...group,{scene:"failure",id:"f"},{scene:"takeover",id:"t"},{scene:"approval",id:"a"}];
  expect(choose(queue,p)?.scene).toBe("takeover");
  p.sounds.takeover.enabled=false;
  expect(choose(queue,p)?.scene).toBe("failure");
  p.volume=0;
  expect(choose(queue,p)).toBeUndefined();
  p.volume=55;p.enabled=false;
  expect(choose(queue,p)).toBeUndefined();
});

test("a repeated phone snapshot, matching durable result and final chat response play once",()=>{
  const out:Signal[]=[];
  const alerts=createAlerts(preferences, s=>out.push(s));
  const t={id:"errand",phoneId:"phone",runId:"run",status:"done",threadId:"thread"} as PhoneTask;
  alerts.task(t);alerts.task(t);
  alerts.device({kind:"task.done",objectId:"run"} as DeviceEvent);
  alerts.accept({id:"message",thread:"thread",scene:"reply"});
  alerts.flush();
  expect(out.map(s=>s.scene)).toEqual(["done"]);
  alerts.dispose();
});

test("device state, human-only events, business leads and both file directions",()=>{
  for(const [kind,scene] of Object.entries({
    "device.connected":"connect","device.disconnected":"offline","device.mismatch":"mismatch",
    "human.login":"takeover","human.pay":"takeover","human.verify":"takeover","human.face":"takeover",
    "business.lead":"lead","material.received":"material","transfer.sent":"transfer","task.failed":"failure",
  })){
    const p=preferences();
    for(const id of ids)p.sounds[id].enabled=true;
    const out:Signal[]=[];
    const a=createAlerts(()=>p,s=>out.push(s));
    a.device({kind,objectId:"one",phoneId:"phone"} as DeviceEvent);
    a.flush();
    expect(out.map(s=>s.scene)).toEqual([scene]);
    a.dispose();
  }
  const p=preferences();
  p.sounds.recover.enabled=true;p.sounds.offline.enabled=false;
  const out:Signal[]=[];
  const a=createAlerts(()=>p,s=>out.push(s));
  a.device({kind:"device.disconnected",objectId:"d",phoneId:"phone"} as DeviceEvent);
  a.device({kind:"device.connected",objectId:"c",phoneId:"phone"} as DeviceEvent);
  a.flush();
  expect(out.map(s=>s.scene)).toEqual(["recover"]);
});

test("multi-account submissions stay grouped across separate completion windows", () => {
  const out:Signal[] = [];
  const a=createAlerts(preferences,s=>out.push(s));
  a.trackBatch(["first","last"]);
  a.task({id:"first",status:"done"} as PhoneTask);
  a.flush();
  expect(out).toHaveLength(0);
  a.task({id:"last",status:"done"} as PhoneTask);
  a.flush();
  expect(out.map(s=>s.scene)).toEqual(["batch"]);
  a.dispose();
});

test("a failed member is reported and prevents a later batch success", () => {
  const out:Signal[] = [];
  const a=createAlerts(preferences,s=>out.push(s));
  a.trackBatch(["first","last"]);
  a.task({id:"first",status:"failed"} as PhoneTask);
  a.flush();
  a.task({id:"last",status:"done"} as PhoneTask);
  a.flush();
  expect(out.map(s=>s.scene)).toEqual(["failure"]);
  a.dispose();
});
