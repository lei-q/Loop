import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const csvPath = resolve(root, 'docs/plans/loop-alma-commands.csv');
const dispatchPath = resolve(root, 'src-tauri/src/dispatch.rs');
const csv = readFileSync(csvPath, 'utf8').replace(/^\uFEFF/, '');
const dispatch = readFileSync(dispatchPath, 'utf8');

function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch !== '\r') {
      cell += ch;
    }
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  const [header, ...body] = rows;
  return body.filter((r) => r.some(Boolean)).map((r) => Object.fromEntries(header.map((key, i) => [key, r[i] ?? ''])));
}

const rows = parseCsv(csv);
const names = new Map();
const duplicate = [];
for (const row of rows) {
  const name = row['命令'];
  if (!name) continue;
  if (names.has(name)) duplicate.push(name);
  names.set(name, row);
}
const registered = new Set([...dispatch.matchAll(/cmd!\(\s*"([^"]+)"\s*,/g)].map((m) => m[1]));
const remoteRows = rows.filter((row) => row['dispatch 远端级别'] && row['dispatch 远端级别'] !== '未登记');
const missing = remoteRows.filter((row) => !registered.has(row['命令'])).map((row) => row['命令']);
const unlistedDispatchCommands = [...registered]
  .filter((name) => name !== 'loop_x' && !names.has(name))
  .sort();
const report = {
  csvRows: rows.length,
  uniqueCommands: names.size,
  remoteRows: remoteRows.length,
  dispatchCommands: registered.size,
  duplicateCommands: [...new Set(duplicate)].sort(),
  missingDispatchCommands: [...new Set(missing)].sort(),
  unlistedDispatchCommands,
};
console.log(JSON.stringify(report, null, 2));
if (report.duplicateCommands.length || report.missingDispatchCommands.length || report.unlistedDispatchCommands.length) process.exitCode = 1;
