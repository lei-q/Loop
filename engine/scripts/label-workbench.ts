/**
 * 盲标工作台：读取待盲标的 CSV，在网页里逐条看运行过程（每一步的模型判断、动作、执行结果，动作前后截图并排），
 * 填写主标签、次标签、根因步、备注，改动自动写回 CSV。
 *
 * 盲标：只读 CSV 里列出的运行的轨迹，不读标注人 A 的标注（labels*.csv）和自动归因（evolution-dev/attributions.json）。
 * 只监听 127.0.0.1。
 *
 * 用法：node scripts/label-workbench.ts <待盲标的 csv> [--port 4310]
 * 然后用浏览器打开 http://127.0.0.1:4310
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const portAt = argv.indexOf("--port");
const PORT = portAt >= 0 ? Number(argv.splice(portAt, 2)[1]) : 4310;
const CSV = argv[0] ? resolve(argv[0]) : "";
if (!CSV || !existsSync(CSV)) {
  console.error("用法：node scripts/label-workbench.ts <待盲标的 csv> [--port 4310]");
  process.exit(2);
}
const ROOT = new URL("../trajectory-dev/account/", import.meta.url).pathname;

// ---- CSV（支持引号、字段里的逗号和换行；保留 BOM） ----

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((x) => x !== ""));
}

const cell = (s: string) => (/[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

let bom = "";
function load(): { header: string[]; rows: string[][] } {
  let text = readFileSync(CSV, "utf8");
  if (text.startsWith("\uFEFF")) {
    bom = "\uFEFF";
    text = text.slice(1);
  }
  const [header = [], ...rows] = parseCsv(text);
  return { header, rows: rows.map((r) => header.map((_, i) => r[i] ?? "")) };
}

function save(header: string[], rows: string[][]): void {
  const tmp = `${CSV}.tmp`;
  writeFileSync(tmp, bom + [header, ...rows].map((r) => r.map(cell).join(",")).join("\n") + "\n");
  renameSync(tmp, CSV);
}

// ---- 轨迹 ----

/** 运行所在的测试账号目录（按运行 ID 查找）。 */
function accountOf(runId: string): string | null {
  if (!/^[A-Za-z0-9._-]+$/.test(runId)) return null;
  for (const acc of readdirSync(ROOT)) if (existsSync(join(ROOT, acc, "runs", runId, "events.jsonl"))) return acc;
  return null;
}

interface Frame {
  seq: number;
  sha: string | null;
  activity: string;
  elements: string;
}
interface StepCard {
  kind: "step";
  seq: number;
  decisionSeq: number | null;
  decision: string | null;
  reasks: string[];
  action: string;
  guard: string | null;
  exec: string;
  ok: boolean;
  changed: boolean;
  before: Frame | null;
  after: Frame | null;
}
interface InfoRow {
  kind: "info";
  seq: number;
  tone: "subgoal" | "ok" | "bad" | "warn" | "model" | "end";
  text: string;
  frame?: Frame | null;
}

function runView(runId: string) {
  const acc = accountOf(runId);
  if (!acc) return null;
  const events = readFileSync(join(ROOT, acc, "runs", runId, "events.jsonl"), "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
  const started = events.find((e) => e.type === "RunStarted");
  const finished = events.find((e) => e.type === "RunFinished");
  const out: Array<StepCard | InfoRow> = [];
  let lastFrame: Frame | null = null;
  let pendingModel: Array<{ seq: number; text: string; summary: string }> = [];
  let open: StepCard | null = null;
  const flushModels = () => {
    for (const m of pendingModel) out.push({ kind: "info", seq: m.seq, tone: "model", text: `模型（${m.summary}）：${m.text}`, frame: lastFrame });
    pendingModel = [];
  };
  for (const e of events) {
    const p = e.payload ?? {};
    switch (e.type) {
      case "ObservationTaken": {
        const f: Frame = { seq: e.seq, sha: p.frame?.sha256 ?? null, activity: String(p.activity ?? "").split(".").pop() ?? "", elements: p.tree ? "有控件树" : "无控件树" };
        if (open && !open.after) open.after = f;
        lastFrame = f;
        break;
      }
      case "SubgoalStarted":
        flushModels();
        out.push({ kind: "info", seq: e.seq, tone: "subgoal", text: `子目标开始 ${p.subgoal_id}：${p.description}` });
        break;
      case "ModelCalled":
        pendingModel.push({ seq: e.seq, text: String(p.output ?? "").replace(/\s+/g, " "), summary: String(p.input_summary ?? "") });
        break;
      case "ActionRequested": {
        const t = p.target ?? null;
        const what = t ? (t.text ?? t.content_desc ?? t.label ?? (t.bounds ? `坐标 ${t.bounds.join(",")}` : "")) : "";
        const a = p.args ?? {};
        const extra = p.primitive === "act.swipe" ? ` 从(${a.x1},${a.y1})到(${a.x2},${a.y2})` : typeof a.text === "string" ? ` 「${a.text}」` : a.x !== undefined ? ` 坐标(${a.x},${a.y})` : "";
        const decision = pendingModel.at(-1) ?? null;
        open = {
          kind: "step",
          seq: e.seq,
          decisionSeq: decision?.seq ?? null,
          decision: decision?.text ?? null,
          reasks: pendingModel.slice(0, -1).map((m) => `[${m.seq}] ${m.text}`),
          action: `${p.primitive}${what ? ` ${what}` : ""}${extra}`,
          guard: null,
          exec: "",
          ok: true,
          changed: true,
          before: lastFrame,
          after: null,
        };
        pendingModel = [];
        out.push(open);
        break;
      }
      case "GuardDecided":
        if (open && p.verdict !== "allow") {
          open.guard = `守卫：${p.verdict}（${p.reason ?? (p.matched_rules ?? []).join(",")}）`;
          open.exec = "没有执行";
          open.ok = false;
          open.changed = false;
          open.after = null;
          open = null;
        }
        break;
      case "ActionExecuted":
        if (open) {
          open.ok = !!p.ok;
          open.changed = !!p.screen_changed;
          open.exec = `${p.ok ? "成功" : `失败：${p.error ?? ""}`}，画面${p.screen_changed ? "有" : "没有"}变化${p.notes?.length ? `（${p.notes.join("；")}）` : ""}`;
        }
        break;
      case "SubgoalAccepted":
        flushModels();
        open = null;
        out.push({ kind: "info", seq: e.seq, tone: "ok", text: `子目标通过 ${p.subgoal_id}${p.claim ? `｜自报：${p.claim}` : ""}`, frame: lastFrame });
        break;
      case "SubgoalFailed":
        flushModels();
        open = null;
        out.push({ kind: "info", seq: e.seq, tone: "bad", text: `子目标失败 ${p.subgoal_id}`, frame: lastFrame });
        break;
      case "Escalated":
        flushModels();
        out.push({ kind: "info", seq: e.seq, tone: "warn", text: `升级：${p.step}，${p.reason}` });
        break;
      case "AssistanceRequested":
        flushModels();
        out.push({ kind: "info", seq: e.seq, tone: "warn", text: `请人协助：${p.what}` });
        break;
      case "RunFinished":
        flushModels();
        out.push({ kind: "info", seq: e.seq, tone: "end", text: `运行结束：${p.outcome}（自报 ${p.self_reported}）`, frame: lastFrame });
        break;
    }
  }
  flushModels();
  return { runId, account: acc, task: started?.payload?.task_text ?? "", outcome: finished?.payload?.outcome ?? "未结束", items: out };
}

// ---- 服务 ----

const TAGS = ["环境因素", "GUI 外能力缺口", "感知问题", "执行故障", "裁判误判", "任务层缺口", "app 层缺口", "页面层缺口", "其他"];

function send(res: ServerResponse, code: number, body: string | Buffer, type = "application/json; charset=utf-8") {
  res.writeHead(code, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
}
const json = (res: ServerResponse, v: unknown, code = 200) => send(res, code, JSON.stringify(v));

async function body(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/") return send(res, 200, PAGE, "text/html; charset=utf-8");
    if (req.method === "GET" && url.pathname === "/api/sheet") {
      const { header, rows } = load();
      return json(res, { file: CSV, header, rows, tags: TAGS });
    }
    let m = url.pathname.match(/^\/api\/run\/([A-Za-z0-9._-]+)$/);
    if (req.method === "GET" && m) {
      const v = runView(m[1]!);
      return v ? json(res, v) : json(res, { error: "找不到这次运行的轨迹" }, 404);
    }
    m = url.pathname.match(/^\/blob\/([A-Za-z0-9._-]+)\/([0-9a-f]{64})$/);
    if (req.method === "GET" && m) {
      const f = join(ROOT, m[1]!, "blobs", `${m[2]}.png`);
      return existsSync(f) ? send(res, 200, readFileSync(f), "image/png") : send(res, 404, "not found", "text/plain");
    }
    m = url.pathname.match(/^\/api\/row\/(\d+)$/);
    if (req.method === "POST" && m) {
      const { header, rows } = load();
      const i = Number(m[1]);
      if (!rows[i]) return json(res, { error: "没有这一行" }, 404);
      const patch = JSON.parse(await body(req)) as Record<string, string>;
      for (const [k, v] of Object.entries(patch)) {
        const col = header.indexOf(k);
        // 只允许改标注列，运行 ID、任务等原始信息不动
        if (col >= 0 && ["主标签", "次标签", "根因步", "备注"].includes(k)) rows[i]![col] = String(v);
      }
      save(header, rows);
      return json(res, { ok: true, row: rows[i] });
    }
    send(res, 404, "not found", "text/plain");
  } catch (e) {
    json(res, { error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
server.listen(PORT, "127.0.0.1", () => console.log(`盲标工作台：http://127.0.0.1:${PORT}  （表格：${CSV}）`));

// ---- 页面 ----

const PAGE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>盲标工作台</title>
<style>
:root{--bg:#f6f6f4;--panel:#fff;--line:#e4e2dd;--ink:#222;--mute:#777;--ok:#1f7a4d;--bad:#b3261e;--warn:#a15c00;--accent:#2f5bd3}
*{box-sizing:border-box}body{margin:0;font:14px/1.5 -apple-system,"PingFang SC","Helvetica Neue",sans-serif;color:var(--ink);background:var(--bg);height:100vh;display:grid;grid-template-columns:260px 1fr 330px}
aside,main,section{overflow:auto;height:100vh}
aside{border-right:1px solid var(--line);background:var(--panel)}
aside h1{font-size:14px;margin:0;padding:12px 14px;border-bottom:1px solid var(--line)}
aside .prog{font-weight:400;color:var(--mute);font-size:12px;display:block}
.run{padding:8px 14px;border-bottom:1px solid var(--line);cursor:pointer}
.run:hover{background:#f2f4fb}.run.on{background:#e8eefc}
.run .id{font:12px ui-monospace,Menlo,monospace;color:var(--mute)}
.run .t{font-size:13px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.run .tag{font-size:12px}.done .tag{color:var(--ok)}.todo .tag{color:var(--warn)}
main{padding:16px 20px}
.head h2{margin:0 0 4px;font-size:17px}.head .meta{color:var(--mute);font-size:12px;margin-bottom:12px}
.step{background:var(--panel);border:1px solid var(--line);border-radius:8px;margin:0 0 10px;padding:10px 12px;display:grid;grid-template-columns:1fr auto;gap:10px;cursor:pointer}
.step.root{outline:2px solid var(--accent)}
.step .seq{font:12px ui-monospace,Menlo,monospace;color:var(--mute)}
.step .dec{color:#444;font-size:13px;word-break:break-all;margin:4px 0}
.step .act{font-weight:600}.step .exec.bad{color:var(--bad)}.step .exec.same{color:var(--warn)}
.step .reask{font-size:12px;color:var(--mute);word-break:break-all}
.shots{display:flex;gap:6px;align-items:flex-start}
.shot{text-align:center;font-size:11px;color:var(--mute)}
.shot img{width:120px;border:1px solid var(--line);border-radius:4px;display:block;cursor:zoom-in;background:#ddd;min-height:60px}
.info{padding:6px 12px;margin:0 0 10px;border-left:3px solid var(--line);font-size:13px;word-break:break-all;display:flex;gap:10px;justify-content:space-between;cursor:pointer}
.info.root{outline:2px solid var(--accent)}
.info.subgoal{border-color:var(--accent);background:#eef2fd}.info.ok{border-color:var(--ok);background:#eaf6ef}.info.bad{border-color:var(--bad);background:#fbeceb}
.info.warn{border-color:var(--warn);background:#fdf3e6}.info.model{border-color:#bbb;color:#555}.info.end{border-color:#333;background:#eee;font-weight:600}
.info img{width:70px;border:1px solid var(--line);border-radius:3px;cursor:zoom-in}
section{border-left:1px solid var(--line);background:var(--panel);padding:14px}
section h3{margin:0 0 8px;font-size:14px}
label{display:block;font-size:12px;color:var(--mute);margin:12px 0 4px}
.tags{display:flex;flex-wrap:wrap;gap:6px}
.tags button{border:1px solid var(--line);background:#fff;border-radius:14px;padding:3px 10px;font-size:13px;cursor:pointer}
.tags button.on{background:var(--accent);border-color:var(--accent);color:#fff}
.tags button kbd{font-size:10px;color:inherit;opacity:.6;margin-right:3px}
input,textarea{width:100%;border:1px solid var(--line);border-radius:6px;padding:6px 8px;font:inherit}
textarea{min-height:110px;resize:vertical}
.status{font-size:12px;color:var(--mute);margin-top:10px;min-height:18px}
.keys{font-size:12px;color:var(--mute);margin-top:18px;line-height:1.8}
kbd{font:11px ui-monospace,Menlo,monospace;border:1px solid #ccc;border-bottom-width:2px;border-radius:3px;padding:0 4px;background:#fafafa}
.nav{display:flex;gap:8px;margin-top:14px}.nav button{flex:1;padding:6px;border:1px solid var(--line);border-radius:6px;background:#fff;cursor:pointer}
#zoom{position:fixed;inset:0;background:rgba(0,0,0,.8);display:none;align-items:center;justify-content:center;gap:16px;z-index:9}
#zoom img{max-height:94vh;max-width:46vw;border-radius:6px;background:#fff}
#zoom .cap{color:#fff;text-align:center;font-size:13px;margin-top:4px}
.empty{color:var(--mute);padding:40px}
</style></head><body>
<aside><h1>盲标工作台<span class="prog" id="prog"></span></h1><div id="list"></div></aside>
<main id="main"><div class="empty">左侧选一条运行开始。</div></main>
<section id="form"></section>
<div id="zoom"></div>
<script>
let sheet=null,cur=-1,run=null,timer=null;
const col=n=>sheet.header.indexOf(n);
const val=(i,n)=>col(n)>=0?sheet.rows[i][col(n)]:"";
const esc=s=>String(s??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
async function init(){sheet=await (await fetch("/api/sheet")).json();renderList();const first=sheet.rows.findIndex((_,i)=>!val(i,"主标签"));openRow(first>=0?first:0)}
function renderList(){const done=sheet.rows.filter((_,i)=>val(i,"主标签")).length;
 document.getElementById("prog").textContent="已标 "+done+" / "+sheet.rows.length+"　·　"+sheet.file.split("/").pop();
 document.getElementById("list").innerHTML=sheet.rows.map((r,i)=>{const t=val(i,"主标签");return '<div class="run '+(t?"done":"todo")+(i===cur?" on":"")+'" onclick="openRow('+i+')"><div class="id">'+esc(val(i,"run_id"))+'</div><div class="t">'+esc(val(i,"任务"))+'</div><div class="tag">'+(t?"✓ "+esc(t)+(val(i,"根因步")?" · 根因步 "+esc(val(i,"根因步")):""):"未标")+"</div></div>"}).join("")}
async function openRow(i){if(i<0||i>=sheet.rows.length)return;cur=i;renderList();renderForm();
 document.getElementById("main").innerHTML='<div class="empty">加载中…</div>';
 const r=await fetch("/api/run/"+encodeURIComponent(val(i,"run_id")));run=await r.json();
 if(run.error){document.getElementById("main").innerHTML='<div class="empty">'+esc(run.error)+"</div>";return}
 renderRun();document.querySelector(".run.on")?.scrollIntoView({block:"nearest"});document.getElementById("main").scrollTop=0}
const img=(f,label)=>f&&f.sha?'<div class="shot"><img loading="lazy" src="/blob/'+run.account+"/"+f.sha+'" onclick="event.stopPropagation();zoom(this)" data-cap="'+esc(label+" · 第 "+f.seq+" 步观察 · "+f.activity+" · "+f.elements)+'"><div>'+esc(label)+" #"+f.seq+"</div></div>":'<div class="shot"><div style="width:120px;padding:20px 0;border:1px dashed #ccc">'+esc(label)+"无截图</div></div>";
function renderRun(){const root=val(cur,"根因步");
 const h='<div class="head"><h2>'+esc(run.task)+'</h2><div class="meta">'+esc(run.runId)+" · "+esc(run.account)+" · 运行结果 "+esc(run.outcome)+" · 自评 "+esc(val(cur,"自评"))+" · 点一步设为根因步</div></div>";
 const body=run.items.map(x=>{const rootSeq=x.kind==="step"?(x.decisionSeq??x.seq):x.seq;const isRoot=root&&String(rootSeq)===root;
  if(x.kind==="step")return '<div class="step'+(isRoot?" root":"")+'" onclick="setRoot('+rootSeq+')"><div><div class="seq">第 '+(x.decisionSeq??"–")+" 步决策 · 第 "+x.seq+' 步动作</div>'+(x.reasks.length?'<div class="reask">重问：'+x.reasks.map(esc).join("<br>")+"</div>":"")+(x.decision?'<div class="dec">'+esc(x.decision)+"</div>":"")+'<div class="act">'+esc(x.action)+"</div>"+(x.guard?'<div class="exec bad">'+esc(x.guard)+"</div>":"")+'<div class="exec '+(!x.ok?"bad":!x.changed?"same":"")+'">'+esc(x.exec)+'</div></div><div class="shots">'+img(x.before,"动作前")+img(x.after,"动作后")+"</div></div>";
  return '<div class="info '+x.tone+(isRoot?" root":"")+'" onclick="setRoot('+x.seq+')"><div>['+x.seq+"] "+esc(x.text)+"</div>"+(x.frame&&x.frame.sha&&x.tone!=="model"?'<img loading="lazy" src="/blob/'+run.account+"/"+x.frame.sha+'" onclick="event.stopPropagation();zoom(this)" data-cap="第 '+x.frame.seq+' 步观察">':"")+"</div>"}).join("");
 document.getElementById("main").innerHTML=h+body}
function renderForm(){const tags=sheet.tags,m=val(cur,"主标签"),s=val(cur,"次标签");
 const btns=(name,on,keys)=>tags.map((t,k)=>'<button class="'+(t===on?"on":"")+'" onclick="pick(\\''+name+"','"+t+"')\\">"+(keys?"<kbd>"+(k+1)+"</kbd>":"")+esc(t)+"</button>").join("");
 document.getElementById("form").innerHTML='<h3>第 '+(cur+1)+" / "+sheet.rows.length+' 条</h3><label>主标签（按判定顺序，第一个“是”）</label><div class="tags">'+btns("主标签",m,true)+'</div><label>次标签（可空；自报成功但没做成要加“裁判误判”）</label><div class="tags">'+btns("次标签",s,false)+'<button onclick="pick(\\'次标签\\',\\'\\')">清空</button></div><label>根因步（点中间的步骤，或直接填序号）</label><input id="root" value="'+esc(val(cur,"根因步"))+'" oninput="edit(\\'根因步\\',this.value)"><label>备注（理由；拿不准就写“不确定”和原因）</label><textarea id="note" oninput="edit(\\'备注\\',this.value)">'+esc(val(cur,"备注"))+'</textarea><div class="status" id="st"></div><div class="nav"><button onclick="openRow(cur-1)">← 上一条</button><button onclick="openRow(cur+1)">下一条 →</button></div><div class="keys"><kbd>1</kbd>–<kbd>9</kbd> 选主标签　<kbd>J</kbd>/<kbd>K</kbd> 下一条/上一条<br><kbd>N</kbd> 下一条未标的　<kbd>Esc</kbd> 关闭大图<br>改动自动保存到 CSV</div>'}
async function put(patch){const st=document.getElementById("st");st.textContent="保存中…";
 const r=await fetch("/api/row/"+cur,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(patch)});const j=await r.json();
 if(j.ok){sheet.rows[cur]=j.row;st.textContent="已保存 "+new Date().toLocaleTimeString();renderList()}else st.textContent="保存失败："+j.error}
function pick(name,v){if(name==="次标签"&&v===val(cur,"次标签"))v="";put({[name]:v}).then(renderForm)}
function edit(name,v){sheet.rows[cur][col(name)]=v;clearTimeout(timer);timer=setTimeout(()=>put({[name]:v}),400);if(name==="根因步")renderRun()}
function setRoot(seq){document.getElementById("root").value=seq;sheet.rows[cur][col("根因步")]=String(seq);put({"根因步":String(seq)});renderRun()}
function zoom(el){const z=document.getElementById("zoom");const card=el.closest(".step");const imgs=card?[...card.querySelectorAll("img")]:[el];
 z.innerHTML=imgs.map(i=>'<div><img src="'+i.src+'"><div class="cap">'+esc(i.dataset.cap||"")+"</div></div>").join("");z.style.display="flex";z.onclick=()=>z.style.display="none"}
document.addEventListener("keydown",e=>{if(e.target.matches("input,textarea"))return;
 if(e.key==="Escape")document.getElementById("zoom").style.display="none";
 else if(e.key==="j")openRow(cur+1);else if(e.key==="k")openRow(cur-1);
 else if(e.key==="n"){const i=sheet.rows.findIndex((_,k)=>k>cur&&!val(k,"主标签"));openRow(i>=0?i:sheet.rows.findIndex((_,k)=>!val(k,"主标签")))}
 else if(/^[1-9]$/.test(e.key)&&sheet.tags[+e.key-1])pick("主标签",sheet.tags[+e.key-1])});
init();
</script></body></html>`;
