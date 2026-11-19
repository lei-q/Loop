// Build the updater manifest (latest.json) from a folder of release files.
//   node scripts/latest-json.mjs <dir> <version> <download base url> [notes file] [--merge latest.json] [--out file]
// Looks for Loop_<platform>.<ext> + .sig, e.g. Loop_darwin-aarch64.app.tar.gz(.sig),
// Loop_windows-x86_64-setup.exe(.sig). GitHub and Gitee use the same manifest; only the
// download base URL differs.
//   --merge  start from an existing manifest of the SAME version (platforms built elsewhere, e.g.
//            the macOS ones when this runs on the Windows machine); files found in <dir> win.
//   --out    write the manifest to a file as UTF-8 (a shell redirect on Windows PowerShell 5.1
//            would write UTF-16).
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const flags = {};
const pos = [];
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--merge" || argv[i] === "--out") flags[argv[i].slice(2)] = argv[++i];
  else pos.push(argv[i]);
}
const [dir, version, base, notesFile] = pos;
if (!dir || !version || !base) {
  console.error("usage: latest-json.mjs <dir> <version> <base url> [notes file] [--merge latest.json] [--out file]");
  process.exit(2);
}
const platforms = {};
let oldNotes = "";
if (flags.merge && existsSync(flags.merge)) {
  const old = JSON.parse(readFileSync(flags.merge, "utf8"));
  if (old.version === version) {
    Object.assign(platforms, old.platforms);
    oldNotes = old.notes || "";
  } else {
    console.error(`--merge: ${flags.merge} is version ${old.version}, not ${version}; not merging`);
  }
}
for (const f of readdirSync(dir)) {
  const m = f.match(/^Loop_((?:darwin|windows)-(?:aarch64|x86_64))(?:-setup\.exe|\.app\.tar\.gz)$/);
  if (!m || !existsSync(join(dir, f + ".sig"))) continue;
  platforms[m[1]] = { signature: readFileSync(join(dir, f + ".sig"), "utf8").trim(), url: `${base.replace(/\/$/, "")}/${f}` };
}
if (!Object.keys(platforms).length) {
  console.error("no signed update packages found in " + dir);
  process.exit(1);
}
const notes = notesFile && existsSync(notesFile) ? readFileSync(notesFile, "utf8").trim() : oldNotes;
const json = JSON.stringify({ version, notes, pub_date: new Date().toISOString(), platforms }, null, 2);
if (flags.out) writeFileSync(flags.out, json + "\n");
else console.log(json);
