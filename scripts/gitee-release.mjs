// Gitee side of a release: copy the GitHub release of a tag to Gitee, for users in China.
//
//   LOOP_GITEE_TOKEN=… node scripts/gitee-release.mjs [tag]
//
// 1. Waits until lei-q/loop-releases (public, on GitHub) has the release for the tag — the
//    GitHub Actions build takes ~30 min after the tag is pushed.
// 2. Creates the same release in callfans/loop-releases (public, on Gitee) and uploads every
//    file (installers, update packages, signatures).
// 3. Writes latest.json pointing at the Gitee download URLs and commits it to that repo, so
//    Loop in China reads https://gitee.com/callfans/loop-releases/raw/master/latest.json.
// Safe to re-run: files already on the Gitee release are skipped.
import { execSync } from "node:child_process";
import dns from "node:dns";
import fs from "node:fs";
import path from "node:path";
import net from "node:net";

// Some networks hang on the IPv6 address of GitHub / Gitee; try IPv4 first and fall back fast.
dns.setDefaultResultOrder("ipv4first");
try { net.setDefaultAutoSelectFamilyAttemptTimeout?.(2000); } catch { /* old Node */ }

const GH_REPO = "lei-q/loop-releases";
const GITEE_REPO = process.env.GITEE_RELEASES_REPO || "callfans/loop-releases";
const BRANCH = process.env.GITEE_RELEASES_BRANCH || "master";
const TOKEN = process.env.LOOP_GITEE_TOKEN || process.env.GITEE_TOKEN;
const WAIT_MIN = Number(process.env.WAIT_MINUTES || 90);
const API = "https://gitee.com/api/v5";
// RELEASE_DIR=out: take the files (and notes.md next to it / RELEASE_NOTES) from disk instead of
// downloading them from GitHub — used by the GitHub Actions job, which has them already and a
// fast link to Gitee (GitHub downloads from inside China can be 10 KB/s).
const RELEASE_DIR = process.env.RELEASE_DIR;

if (!TOKEN) {
  console.error("LOOP_GITEE_TOKEN is not set (Gitee 私人令牌, with projects scope; the variable name cannot start with GITEE_)");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tagName() {
  const arg = process.argv[2];
  if (arg) return arg;
  for (const k of ["GITEE_TAG", "GITEE_TAG_NAME", "GITEE_REF", "GITEE_BRANCH", "CI_COMMIT_REF_NAME"]) {
    const v = (process.env[k] || "").replace(/^refs\/tags\//, "");
    if (/^v\d/.test(v)) return v;
  }
  try {
    return execSync("git describe --tags --exact-match", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return "";
  }
}

async function gh(path) {
  const r = await fetch(`https://api.github.com/repos/${GH_REPO}${path}`, { headers: { "User-Agent": "loop-release", Accept: "application/vnd.github+json" } });
  return r.status === 404 ? null : r.ok ? r.json() : Promise.reject(new Error(`GitHub ${path}: ${r.status} ${await r.text()}`));
}

async function gitee(method, path, body) {
  const url = `${API}/repos/${GITEE_REPO}${path}${method === "GET" ? `${path.includes("?") ? "&" : "?"}access_token=${TOKEN}` : ""}`;
  const init = { method, headers: {} };
  if (method !== "GET") {
    if (body instanceof FormData) {
      body.append("access_token", TOKEN);
      init.body = body;
    } else {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify({ access_token: TOKEN, ...body });
    }
  }
  const r = await fetch(url, init);
  if (r.status === 404 && method === "GET") return null;
  if (!r.ok) throw new Error(`Gitee ${method} ${path}: ${r.status} ${await r.text()}`);
  return r.status === 204 ? null : r.json();
}

/**
 * One file into a Gitee release. Gitee sometimes answers 200 with {"message": …} and no file,
 * so success means "the response is an attached file"; anything else is retried (fresh form
 * each time — a FormData body can't be sent twice).
 */
async function upload(releaseId, name, buf) {
  let last;
  for (let t = 1; t <= 4; t++) {
    try {
      const fd = new FormData();
      fd.append("access_token", TOKEN);
      fd.append("file", new Blob([buf]), name);
      const r = await fetch(`${API}/repos/${GITEE_REPO}/releases/${releaseId}/attach_files`, { method: "POST", body: fd });
      const text = await r.text();
      if (r.ok) {
        let j = null;
        try { j = JSON.parse(text); } catch { /* not JSON */ }
        if (j && (j.id || j.name)) return j;
        last = new Error(`200 but no file in the answer: ${text.slice(0, 160)}`);
      } else {
        if (r.status >= 400 && r.status < 500 && r.status !== 429) throw new Error(`upload ${name}: ${r.status} ${text.slice(0, 200)}`);
        last = new Error(`${r.status} ${text.slice(0, 160)}`);
      }
    } catch (e) {
      if (/^upload .*: 4\d\d/.test(e.message)) throw e;
      last = e;
    }
    console.log(`retry ${name} (${t}): ${last.message}`);
    await sleep(8000 * t);
  }
  throw new Error(`upload ${name} failed: ${last?.message}`);
}

/** One release file from GitHub, retried: they are 10–100 MB and the connection may drop. */
async function download(a) {
  if (a.path) return fs.readFileSync(a.path);
  let last;
  for (let t = 1; t <= 4; t++) {
    try {
      const res = await fetch(a.browser_download_url, { headers: { "User-Agent": "loop-release" } });
      if (!res.ok) throw new Error(`download ${a.name}: ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      last = new Error(`${e.message}${e.cause ? ` (${e.cause.code || e.cause.message})` : ""}`);
      console.log(`retry download ${a.name} (${t}): ${last.message}`);
      await sleep(5000 * t);
    }
  }
  throw new Error(`download ${a.name} failed: ${last.message}`);
}

async function main() {
  let tag = tagName();
  if (!tag) {
    const latest = await gh("/releases/latest");
    tag = latest?.tag_name;
    console.log(`no tag in the environment, using the latest GitHub release ${tag}`);
  }
  if (!tag) throw new Error("no tag");
  console.log(`release ${tag}`);

  // 1. The files: from disk (GitHub Actions) or wait for the GitHub release (with latest.json,
  //    the last thing it uploads).
  let rel;
  if (RELEASE_DIR) {
    const notes = process.env.RELEASE_NOTES && fs.existsSync(process.env.RELEASE_NOTES) ? fs.readFileSync(process.env.RELEASE_NOTES, "utf8") : tag;
    rel = { name: `Loop ${tag.slice(1)}`, body: notes, assets: fs.readdirSync(RELEASE_DIR).map((n) => ({ name: n, path: path.join(RELEASE_DIR, n) })) };
    if (!rel.assets.some((a) => a.name === "latest.json")) throw new Error(`no latest.json in ${RELEASE_DIR}`);
  } else {
    for (let i = 0; ; i++) {
      rel = await gh(`/releases/tags/${tag}`);
      if (rel?.assets?.some((a) => a.name === "latest.json")) break;
      if (i * 60 >= WAIT_MIN * 60) throw new Error(`GitHub release ${tag} not ready after ${WAIT_MIN} min`);
      console.log(`waiting for GitHub release ${tag}… (${i} min)`);
      await sleep(60_000);
    }
  }

  // 2. Gitee release + files.
  let gr = await gitee("GET", `/releases/tags/${encodeURIComponent(tag)}`);
  if (!gr || !gr.id) {
    gr = await gitee("POST", "/releases", { tag_name: tag, name: rel.name || `Loop ${tag.slice(1)}`, body: rel.body || tag, target_commitish: BRANCH, prerelease: false });
    console.log(`created Gitee release ${gr.id}`);
  }
  // A release another machine already created (macOS first, Windows later, or the reverse) has
  // notes without this machine's rows: bring them up to date.
  if (RELEASE_DIR && rel.body && gr.body !== rel.body) {
    try {
      await gitee("PATCH", `/releases/${gr.id}`, { tag_name: tag, name: rel.name || gr.name, body: rel.body, prerelease: false, target_commitish: BRANCH });
      console.log("updated the Gitee release notes");
    } catch (e) {
      console.log(`could not update the release notes (${e.message.slice(0, 120)}), continuing`);
    }
  }
  const have = new Set(((await gitee("GET", `/releases/${gr.id}/attach_files?per_page=100`)) || []).map((f) => f.name));
  const giteeBase = `https://gitee.com/${GITEE_REPO}/releases/download/${tag}`;
  let manifest;
  for (const a of rel.assets) {
    const buf = await download(a);
    if (a.name === "latest.json") {
      manifest = JSON.parse(buf.toString("utf8"));
      continue;
    }
    if (have.has(a.name)) {
      console.log(`skip ${a.name} (already on Gitee)`);
      continue;
    }
    await upload(gr.id, a.name, buf);
    console.log(`uploaded ${a.name} (${(buf.length / 1048576).toFixed(1)} MB)`);
  }

  // Check every file is really attached before pointing users at it.
  const now = new Set(((await gitee("GET", `/releases/${gr.id}/attach_files?per_page=100`)) || []).map((f) => f.name));
  const missing = rel.assets.map((a) => a.name).filter((n) => n !== "latest.json" && !now.has(n));
  if (missing.length) throw new Error(`files missing on Gitee after upload: ${missing.join(", ")}`);
  console.log(`all ${rel.assets.length - 1} files on Gitee`);

  // 3. latest.json → Gitee URLs, committed to the repo (Gitee has no /releases/latest/download).
  for (const p of Object.values(manifest.platforms)) p.url = `${giteeBase}/${p.url.split("/").pop()}`;
  const content = Buffer.from(JSON.stringify(manifest, null, 2)).toString("base64");
  const cur = await gitee("GET", `/contents/latest.json?ref=${BRANCH}`);
  const sha = cur && !Array.isArray(cur) ? cur.sha : undefined;
  await gitee(sha ? "PUT" : "POST", "/contents/latest.json", { content, sha, branch: BRANCH, message: `Loop ${manifest.version}` });
  console.log(`latest.json → ${manifest.version} (https://gitee.com/${GITEE_REPO}/raw/${BRANCH}/latest.json)`);
}

main().catch((e) => {
  console.error(e.message || e, e.cause ? `(${e.cause.code || e.cause.message})` : "");
  process.exit(1);
});
