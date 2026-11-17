// Build the updater manifest (latest.json) from a folder of release files.
//   node scripts/latest-json.mjs <dir> <version> <download base url> [notes file]
// Looks for Loop_<platform>.<ext> + .sig, e.g. Loop_darwin-aarch64.app.tar.gz(.sig),
// Loop_windows-x86_64-setup.exe(.sig). GitHub and Gitee use the same manifest; only the
// download base URL differs.
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const [dir, version, base, notesFile] = process.argv.slice(2);
if (!dir || !version || !base) {
  console.error("usage: latest-json.mjs <dir> <version> <base url> [notes file]");
  process.exit(2);
}
const platforms = {};
for (const f of readdirSync(dir)) {
  const m = f.match(/^Loop_((?:darwin|windows)-(?:aarch64|x86_64))(?:-setup\.exe|\.app\.tar\.gz)$/);
  if (!m || !existsSync(join(dir, f + ".sig"))) continue;
  platforms[m[1]] = { signature: readFileSync(join(dir, f + ".sig"), "utf8").trim(), url: `${base.replace(/\/$/, "")}/${f}` };
}
if (!Object.keys(platforms).length) {
  console.error("no signed update packages found in " + dir);
  process.exit(1);
}
const notes = notesFile && existsSync(notesFile) ? readFileSync(notesFile, "utf8").trim() : "";
console.log(JSON.stringify({ version, notes, pub_date: new Date().toISOString(), platforms }, null, 2));
