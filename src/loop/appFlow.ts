import type { AccountView } from "./api";

const row = 66;
export const band = 16;

// Keep one continuous lane per binding. Adjacent lanes stack into a wider
// ribbon where several accounts share both an app and a phone.
export function layoutBindings<T extends Pick<AccountView, "platform" | "phoneId" | "id">>(accounts: T[]) {
  const groups = new Map<string, T[]>();
  const devices = new Map<string, { id: string; count: number; sum: number; used: number }>();
  for (const a of accounts) {
    if (!groups.has(a.platform)) groups.set(a.platform, []);
    groups.get(a.platform)!.push(a);
  }
  let start = 0;
  const apps = Array.from(groups, ([id, members]) => {
    const count = members.length;
    const y = (start + count / 2) * row;
    start += count;
    for (const a of members) {
      const device = devices.get(a.phoneId) ?? { id: a.phoneId, count: 0, sum: 0, used: 0 };
      device.count++;
      device.sum += y;
      devices.set(a.phoneId, device);
    }
    return { id, members, y, height: Math.max(54, count * band) };
  });

  // Order phones by the average position of their incoming links to limit crossings.
  const height = accounts.length * row;
  const sorted = [...devices.values()].sort((a,b) => a.sum/a.count - b.sum/b.count);
  const size = (count: number) => Math.max(50, count * band);
  const gap = (height - sorted.reduce((n,p) => n + size(p.count), 0)) / (sorted.length || 1);
  let top = 0;
  const phones = sorted.map((p, index) => {
    const h = size(p.count);
    const y = top + (gap + h) / 2;
    top += gap + h;
    return { ...p, index, y, height: h };
  });
  const byPhone = new Map(phones.map(p => [p.id, p]));
  let index = 0;
  const lanes = apps.flatMap(app => {
    const ordered = [...app.members].sort((a,b) => byPhone.get(a.phoneId)!.index - byPhone.get(b.phoneId)!.index);
    return ordered.map((account,i) => {
      const phone = byPhone.get(account.phoneId)!;
      return {
        account, y: (index++ + .5) * row,
        appY: app.y + (i + .5 - ordered.length / 2) * band,
        phoneY: phone.y + (phone.used++ + .5 - phone.count / 2) * band,
      };
    });
  });
  return { apps, phones, lanes, height };
}
