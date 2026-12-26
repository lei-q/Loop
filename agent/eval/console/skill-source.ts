import { lookup } from "node:dns/promises";
import { get } from "node:https";
import ip from "ipaddr.js";
import { checked, info, main, portable, rev, text, type Files } from "./skill-files";

export type Source = { url: string; path?: string };
export type Snapshot = {
  source?: Source;
  files: Files;
  excluded: string[];
  sha: string;
  digest: string;
  author: string;
  license: string;
  at: number;
};
export type Pick = { choices: string[] };
export function snapshot(
  raw: Files,
  source?: Source,
  sha = "",
  author = "",
  excluded: string[] = [],
  license = "",
): Snapshot {
  const files = checked(raw),
    meta = info(files);
  license = (license || files.LICENSE || files["LICENSE.md"] || files["LICENSE.txt"] || meta.license || "")
    .trim()
    .slice(0, 32000);
  return {
    files,
    source,
    sha,
    author: meta.author || author,
    license,
    excluded,
    at: Date.now(),
    digest: rev({ ...files, "@license": license, "@excluded": JSON.stringify([...excluded].sort()) }),
  };
}
function publicUrl(input: string, api = false) {
  let u: URL;
  try {
    u = new URL(input);
  } catch {
    throw Error("无效地址，请输入完整的公开 HTTPS 链接");
  }
  if (
    u.protocol !== "https:" ||
    u.port ||
    u.username ||
    u.password ||
    (u.search && !(api && u.hostname === "api.github.com" && u.search === "?recursive=1")) ||
    !u.hostname.includes(".") ||
    ip.isValid(u.hostname) ||
    u.hostname.endsWith(".local")
  )
    throw Error("请输入不含凭据或查询参数的公开 HTTPS 链接");
  u.hash = "";
  return u;
}
// Pin the connection to an approved address. Recheck redirects and never forward local credentials.
export async function download(input: string, limit = 1500000, redirects = 3): Promise<string> {
  const u = publicUrl(input, true);
  const addresses = await lookup(u.hostname, { all: true });
  if (!addresses.length || addresses.some((a) => ip.process(a.address).range() !== "unicast"))
    throw Error("只允许公网地址");
  const address = addresses.find((a) => a.family === 4) ?? addresses[0];
  return new Promise((ok, fail) => {
    const req = get(
      {
        hostname: address.address,
        servername: u.hostname,
        path: u.pathname + u.search,
        agent: false,
        headers: { host: u.host, "user-agent": "LoopSkillLibrary", "accept-encoding": "identity" },
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location && redirects > 0) {
          res.resume();
          ok(download(new URL(res.headers.location, u).href, limit, redirects - 1));
          return;
        }
        if (status !== 200) {
          res.destroy();
          fail(Error("来源返回 HTTP " + status + "，请检查地址、访问权限或请求配额"));
          return;
        }
        const chunks: Buffer[] = [];
        let len = 0;
        res.on("data", (v: Buffer) => {
          if ((len += v.length) > limit) {
            fail(Error("来源响应过大"));
            res.destroy();
          } else chunks.push(v);
        });
        res.on("error", fail);
        res.on("end", () => ok(Buffer.concat(chunks).toString("utf8")));
      },
    );
    const timer = setTimeout(() => {
      fail(Error("访问来源超时"));
      req.destroy();
    }, 15000);
    req.on("close", () => clearTimeout(timer));
    req.on("error", fail);
  });
}

const encode = (s: string) => s.split("/").map(encodeURIComponent).join("/");
async function article(raw: string) {
  if (!/<(?:html|body|pre|article|main|!doctype)\b/i.test(raw) || raw.trimStart().startsWith("---")) return raw;
  const sections: Record<string, string> = {};
  const parser = new HTMLRewriter();
  for (const tag of ["pre", "article", "main", "title"])
    parser.on(tag, {
      text(t) {
        sections[tag] = (sections[tag] || "") + t.text;
      },
      element(e) {
        e.onEndTag(() => {
          sections[tag] = (sections[tag] || "") + "\n";
        });
      },
    });
  for (const tag of ["script", "style", "nav", "form"])
    parser.on(tag, {
      element: (e) => {
        e.remove();
      },
    });
  await parser.transform(new Response(raw)).text();
  const decode = (s: string) =>
    s
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&")
      .trim();
  const pre = decode(sections.pre || "");
  if (pre.startsWith("---")) return pre;
  const body = decode(sections.article || sections.main || pre || "");
  if (!body) throw Error("网页没有可提取的技能，请改用原文链接或粘贴 Markdown");
  if (body.startsWith("---")) return body;
  return (
    "---\nname: " +
    JSON.stringify(decode(sections.title || "网页草稿")) +
    "\ndescription: 请核对网页内容并填写使用场景\n---\n\n" +
    body
  );
}
type Entry = { type: string; path: string; sha: string; mode: string; size?: number };
export async function fetchSource(
  source: Source,
  read: typeof download = download,
  initialCommit?: string,
): Promise<Snapshot | Pick> {
  const url = publicUrl(source.url),
    host = url.hostname;
  if (initialCommit && !/^[a-f0-9]{40}$/i.test(initialCommit)) throw Error("原始提交必须是完整的 40 位 Git SHA");
  if (!["github.com", "www.github.com", "raw.githubusercontent.com"].includes(host)) {
    if (initialCommit) throw Error("只有 GitHub 链接支持指定原始提交");
    const doc = text(await read(url.href));
    return snapshot({ [main]: await article(doc) }, { url: url.href });
  }
  const path = url.pathname.slice(1).split("/").map(decodeURIComponent);
  const [owner, repoPart, ...parts] = path,
    repo = repoPart?.replace(/\.git$/, "");
  if (!owner || !repo || ![owner, repo].every((v) => /^[\w-][\w.-]*$/.test(v)))
    throw Error("需要 GitHub 仓库或技能目录链接");
  if (host === "raw.githubusercontent.com") parts.unshift("blob");
  if (parts[0] && !["tree", "blob"].includes(parts[0])) throw Error("请使用仓库、目录或文件链接");
  const ref = initialCommit || parts[1] || "HEAD",
    sub = parts.slice(2).join("/").replace(/\/$/, "");
  if (!/^[\w-][\w.-]*$/.test(ref)) throw Error("不支持此分支名，可直接填写仓库地址");
  const project = owner + "/" + repo,
    api = "https://api.github.com/repos/" + project;
  const commit = JSON.parse(await read(api + "/commits/" + ref, 5000000));
  const sha = commit.sha;
  if (initialCommit && initialCommit.toLowerCase() !== sha) throw Error("原始提交不匹配");
  if (!/^[a-f0-9]{40}$/.test(sha) || !/^[a-f0-9]{40}$/.test(commit.commit?.tree?.sha))
    throw Error("没有可识别的提交版本");
  const tree = JSON.parse(await read(api + "/git/trees/" + commit.commit.tree.sha + "?recursive=1", 8000000));
  const entries: Entry[] = tree.tree;
  if (tree.truncated || !Array.isArray(entries)) throw Error("仓库目录不完整，请使用原文链接或文件夹");
  const choices = entries
    .filter(
      (e) =>
        e.type === "blob" &&
        e.mode.startsWith("100") &&
        (e.path === main || e.path.endsWith("/" + main)) &&
        (!sub || e.path === sub || e.path.startsWith(sub + "/")),
    )
    .map((e) => e.path);
  if (!choices.length) throw Error("未找到 SKILL.md，请确认分支或路径");
  if (!source.path && choices.length > 1) return { choices };
  const selected = source.path || choices[0];
  if (!choices.includes(selected)) throw Error("原技能已移动或不存在，请重新关联");
  const prefix = selected.slice(0, -main.length);
  const files: Files = {},
    excluded: string[] = [];
  const raw = (p: string) =>
    read("https://raw.githubusercontent.com/" + project + "/" + sha + "/" + encode(p), 500000);
  let size = 0;
  const docs = entries
    .filter((e) => e.type !== "tree" && e.path.startsWith(prefix))
    .filter((e) => {
      const p = e.path.slice(prefix.length);
      if (!portable(p) || e.type !== "blob" || !e.mode.startsWith("100") || p.split("/").some((x) => x === "..")) {
        excluded.push(p + " · " + e.sha.slice(0, 10));
        return false;
      }
      size += e.size || 0;
      return true;
    });
  if (docs.length > 40 || size > 1500000 || excluded.length > 500)
    throw Error("技能目录过大，请通过文件夹导入指定文档");
  for (let i = 0; i < docs.length; i += 4)
    await Promise.all(
      docs.slice(i, i + 4).map(async (e) => {
        files[e.path.slice(prefix.length)] = await raw(e.path);
      }),
    );
  const licence = entries.find((e) => /^LICENSE(?:\.md|\.txt)?$/i.test(e.path) && e.mode.startsWith("100"));
  const license = licence ? (prefix ? await raw(licence.path) : files[licence.path]) : "";
  return snapshot(files, { url: url.href, path: selected }, sha, owner, excluded, license);
}
