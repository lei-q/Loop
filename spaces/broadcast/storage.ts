import type { PublishRecord } from '../sdk';
import type { Draft } from './adapt';

export type Delivery = PublishRecord;
export type MissingReceipt = Pick<PublishRecord,"distribution"|"accountId"|"label"|"submittedAt"> & {reason:string};
export type GroupState = {
  missing?: MissingReceipt[];
  distributionId?: string;
  unverified?: string[];
  sourceThread?:string; sourceContent?:string;
  origin?: string; adapted?: boolean; source: Draft; drafts: Record<string, Draft>;
  // An independent copy is only reviewed against one specific revision of the source.
  basedOn?: Record<string,string>;
  undo?: Record<string,{draft:Draft; customized:boolean; basedOn?:string}>;
  customized: Record<string, boolean>; selected: string[]; time: string; timed: boolean; jobs: Delivery[];
};
export type Groups = Record<string, GroupState>;
export const historyKey = 'loop.broadcast.v3.groups';

let cached: Groups | undefined;
let revision = -1;
function parseGroups(raw: string): Groups {
  const data = JSON.parse(raw);
  if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error('草稿数据格式异常');
  return data;
}

export function readSaved(): Groups {
  return cached ?? parseGroups(localStorage.getItem(historyKey) ?? '{}');
}
interface DraftStore {
  read(revision: number): Promise<{revision:number; body:string|null}>;
  write(revision: number, body: string): Promise<boolean>;
}
let store: DraftStore | undefined;
export async function connectDrafts(host: DraftStore) {
  store = host;
  const remote = await host.read(-1);
  const local = readSaved();
  revision = remote.revision;
  if (!remote.body) throw new Error('草稿版本缺失');
  cached = parseGroups(remote.body);
  if (!localStorage.getItem('loop.broadcast.native.v1')) {
    const additions: Groups = {};
    for (const [key, group] of Object.entries(local)) {
      if (!hasContent(group)) continue;
      const existing = cached[key];
      if (!existing || !hasContent(existing)) additions[key] = group;
      else if (!sameDraft(group, existing) && !cached['desktop:' + key]) additions['desktop:' + key] = group;
    }
    if (Object.keys(additions).length) await saveChanges({},additions);
    localStorage.setItem('loop.broadcast.native.v1','1');
  }
}
export async function refreshDrafts() {
  if (!store || !cached) return;
  const remote = await store.read(revision);
  if (remote.revision <= revision) return;
  if (!remote.body) throw new Error('草稿版本缺失');
  cached = parseGroups(remote.body);
  revision = remote.revision;
  window.dispatchEvent(new Event('loop-drafts'));
}
// The SQLite importer can reorder object keys. Compare values recursively.
function sameDraft(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  // Optional properties with undefined values disappear on JSON/SQLite round trips.
  const entries = Object.entries(left).filter(([,value]) => value !== undefined);
  return entries.length === Object.values(right).filter(value => value !== undefined).length && entries.every(([key,value]) =>
    Object.prototype.hasOwnProperty.call(right,key) && sameDraft(value, (right as Record<string,unknown>)[key]));
}
function hasContent(group: GroupState) {
  return group.source.title || group.source.body || group.source.tags || group.source.files.length || group.jobs.length || group.missing?.length;
}

// Compare each edited group with the version that this window actually loaded.
// Preserve a concurrent edit to the same document as another editable draft.
export async function saveChanges(before: Groups, after: Groups) {
  const changed = Object.keys(after).filter(key => before[key] !== after[key]);
  if (!changed.length) return false;
  const save = async () => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const version = revision;
      const latest = { ...readSaved() };
      let conflict = false;
      for (const key of changed) {
        const other = latest[key];
        const draft = after[key];
        if (other && hasContent(other) && !sameDraft(other, before[key]) && !sameDraft(other, draft)) {
          if (!before[key] && !hasContent(draft)) continue;
          latest['copy:' + crypto.randomUUID()] = other;
          conflict = true;
        }
        latest[key] = draft;
      }
      if (!store) localStorage.setItem(historyKey, JSON.stringify(latest));
      else {
        if (!cached) throw new Error('尚未读取草稿');
        const saved = await store.write(version, JSON.stringify(latest));
        if (!saved) { await refreshDrafts(); continue; }
        if (revision <= version) { cached = latest; revision = version + 1; }
      }
      return conflict;
    }
    throw new Error('其他窗口正在保存草稿，请重试');
  };
  return navigator.locks ? navigator.locks.request(historyKey, save) : save();
}
