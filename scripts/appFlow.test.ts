import { expect, test } from "bun:test";
import { cardHeight, layoutBindings } from "../src/loop/appFlow";
import type { AccountView } from "../src/loop/api";

const accounts = [
  { id:"1", platform:"xhs", phoneId:"B" },
  { id:"2", platform:"douyin", phoneId:"B" },
  { id:"3", platform:"xhs", phoneId:"A" },
  { id:"4", platform:"xhs", phoneId:"B" },
] as AccountView[];

test("each binding keeps its own lane through shared apps and phones", () => {
  const {apps, phones, lanes, band} = layoutBindings(accounts);
  expect(apps.map(a=>a.id)).toEqual(["xhs", "douyin"]);
  expect(phones.map(p=>[p.id,p.count])).toEqual([["A",1],["B",3]]);
  expect(lanes.map(l=>l.account.id)).toEqual(["3","1","4","2"]);
  expect(lanes[2].appY - lanes[1].appY).toBe(band);
  expect(lanes[2].phoneY - lanes[1].phoneY).toBe(band);
  expect(accounts[0].id).toBe("1");
});

test("a shared login keeps the same two-line height as an account", () => {
  const six = Array.from({length:6}, (_,i)=>({...accounts[0],id:String(i)}));
  const {apps, phones, lanes, band, height} = layoutBindings(six);
  expect(apps[0].height).toBe(cardHeight);
  expect(phones[0].height).toBe(cardHeight);
  expect(height).toBe(6 * 56);
  expect(band).toBe(8);
  expect(lanes[5].phoneY - lanes[0].phoneY).toBe(5 * band);
});

test("ribbons stay inside their own nodes at high account counts", () => {
  const many = Array.from({length:120}, (_,i)=>({...accounts[i%4],id:String(i)}));
  const {apps, phones, lanes, height, band} = layoutBindings(many);
  expect(band).toBeGreaterThanOrEqual(2);
  expect(lanes.length).toBe(many.length);
  for (const {account, appY, phoneY} of lanes) {
    const app = apps.find(a=>a.id===account.platform)!;
    const phone = phones.find(p=>p.id===account.phoneId)!;
    expect(Math.abs(appY-app.y) + band/2).toBeLessThanOrEqual(app.height/2);
    expect(Math.abs(phoneY-phone.y) + band/2).toBeLessThanOrEqual(phone.height/2);
  }
  for (const nodes of [apps,phones]) {
    let bottom = 0;
    for (const node of nodes) {
      expect(node.y-node.height/2).toBeGreaterThanOrEqual(bottom);
      bottom = node.y+node.height/2;
    }
    expect(bottom).toBeLessThanOrEqual(height);
  }
});

test("an app with no bindings has no flow, a single binding is centered", () => {
  expect(layoutBindings([])).toEqual({apps:[], phones:[], lanes:[], height:0, band:12});
  const {lanes, height} = layoutBindings([accounts[1]]);
  expect(lanes[0]).toEqual({account:accounts[1], y:height/2, appY:height/2, phoneY:height/2});
});
