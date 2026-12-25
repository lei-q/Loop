import { Database } from "bun:sqlite";
import { existsSync,statSync } from "node:fs";
import { homedir } from "node:os";
import { join,resolve } from "node:path";
import { emptyLabel, mask, type Store, type Sample } from "./domain";
import { fingerprint } from "./store";
import { evidence } from "./evidence";
import { reusable } from "./life";

export function location(){
  if(process.env.LOOP_DB)return resolve(process.env.LOOP_DB);
  if(process.platform==="win32"&&process.env.APPDATA)return join(process.env.APPDATA,"com.loop.desktop","loop.db");
  const root=process.platform==="darwin"?join(homedir(),"Library/Application Support"):process.env.XDG_DATA_HOME||join(homedir(),".local/share");
  return join(root,"com.loop.desktop","loop.db");
}
export function available(){return existsSync(location())}
type Message={seq:number;at:number;role:string;body:string;prior:number|null;platform:string;files:number};
// Read only user-facing text and the platform of account-owned threads. Do not
// retrieve attachments, tool payloads, account names, thread titles or reasoning.
function page(db:Database,since:number,seq:number) {
  return db.query<Message,[number,number]>(`
    SELECT m.rowid AS seq, m.at,m.role,substr(m.text,1,6100) AS body,
      (SELECT p.rowid FROM message p WHERE p.thread_id=m.thread_id AND p.rowid<m.rowid AND p.at>=?1 ORDER BY p.rowid DESC LIMIT 1) AS prior,
      coalesce(a.platform,'') AS platform,
      CASE WHEN json_valid(m.refs) THEN coalesce(json_array_length(m.refs,'$.meta.files'),0)
        + coalesce(json_array_length(m.refs,'$.localFiles'),0)
        + (json_type(m.refs,'$.deviceObservation') IS NOT NULL) ELSE 0 END AS files
    FROM message m LEFT JOIN thread t ON t.id=m.thread_id LEFT JOIN account a ON a.id=t.memory_account
    WHERE m.at>=?1 AND m.rowid>?2 ORDER BY m.rowid LIMIT 300
  `).all(since,seq);
}
const correction=/^(?:不对|错了|不是这个|不是让你|不是要|我要的是|我说的是|我问的是|你搞错|你理解错|你没理解|应该是|怎么又|重新来|答非所问)/;
function text(m:Message){
  if(m.files || /^(?:（系统通知|【系统通知|系统通知：|:::|我把手机交还给你了)/.test(m.body.trim()))return "";
  if(/(?:验证码|密码|口令|密钥|银行卡|身份证|私信内容|access[_ -]?token|Bearer\s|BEGIN .*PRIVATE KEY)/i.test(m.body))return "";
  return mask(m.body).slice(0,m.role==="loop"?6000:3000);
}
export function collect(s:Store,mode:"start"|"week"|"poll"|"pause",path=location(),now=Date.now()){
  if(mode==="pause"){
    if(s.feed){s.feed.enabled=false;s.feed.links={}}
    return;
  }
  if(mode==="poll"&&!s.feed?.enabled)return;
  if(mode!=="poll"&&s.feed?.enabled)throw Error("已开启自动收集");
  if(mode==="week"&&s.feed)throw Error("仅首次连接可补看最近 7 天");
  if(!existsSync(path))throw Error("没有找到本机 LOOP 数据库，请先打开 LOOP");
  const key=new Bun.CryptoHasher("sha256").update(resolve(path)+":"+statSync(path).birthtimeMs).digest("hex");
  if(s.feed?.key && s.feed.key!==key)throw Error("本机数据库已更换，已停止读取，请核对 LOOP_DB");
  const db=new Database(path,{readonly:true});
  try{
    db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=300");
    if(mode!=="poll"){
      const start=mode==="week" ? 0 : (db.query("SELECT coalesce(max(rowid),0) AS seq FROM message").get() as {seq:number}).seq;
      s.feed={enabled:true,since:mode==="week"?now-7*86400000:now,seq:start,checked:now,key,seen:s.feed?.seen??0,links:{}};
    }
    const f=s.feed!;
    const byId=new Map(s.samples.map(x=>[x.id,x]));
    // Previous imports have no flow. Retry once on the next poll, also covering
    // the short interval between committing a message and writing its trace.
    const pending=Object.entries(f.links).filter(([seq,id])=>{
      const x=byId.get(id);
      return Number(seq)>(f.traceThrough??0)&&x?.incoming&&x.count===1&&x.status!=="excluded"&&(!x.flow||x.flow.partial);
    });
    if(pending.length){
      const linked=db.query<{seq:number;at:number;body:string},[string,number]>(`
        SELECT rowid seq,at,substr(text,1,6100) body FROM message
        WHERE role='loop' AND rowid IN (SELECT value FROM json_each(?1)) AND at>=?2
      `).all(JSON.stringify(pending.map(([seq])=>Number(seq))),f.since);
      const matches=linked.filter(row=>{
        const x=byId.get(f.links[row.seq])!;
        return Date.parse(x.created)===row.at&&mask(row.body).slice(0,6000)===x.observed;
      });
      for(const [seq,trace] of evidence(db,matches.map(row=>row.seq))){
        const x=byId.get(f.links[seq])!;
        if(!x.flow||!trace.partial)x.flow=trace;
      }
    }
    f.traceThrough=f.seq;
    const events=page(db,f.since,f.seq);
    if(!events.length)return;
    const traces=evidence(db,events.filter(x=>x.role==="loop"&&text(x)).map(x=>x.seq));
    const same=new Map(s.samples.filter(x=>x.incoming&&reusable(x)).map(x=>[fingerprint(x),x]));
    const previous=db.query<Message,[number,number]>(`
      SELECT rowid AS seq,role,at,substr(text,1,3100) AS body,
        CASE WHEN json_valid(refs) THEN coalesce(json_array_length(refs,'$.meta.files'),0)
        + coalesce(json_array_length(refs,'$.localFiles'),0) ELSE 0 END AS files
      FROM message WHERE rowid=?1 AND at>=?2 AND role='user'
    `);
    for(const event of events){
      f.seq=event.seq;
      const body=text(event);
      if(!body||!event.prior)continue;
      const linked=byId.get(f.links[event.prior]);
      if(event.role==="user"){
        if(linked&&/^(?:那|还有|然后|再查|再看看|上周呢|今天呢|昨天呢|为什么)/.test(body))f.links[event.seq]=linked.id;
        if(linked && correction.test(body)){
          linked.correction=body.slice(0,600);
          if(linked.status==="accepted" && linked.issue==="判断正确"){linked.status="pending";linked.revision++;linked.train=false}
        }
        continue;
      }
      if(event.role!=="loop")continue;
      const q=previous.get(event.prior,f.since);
      if(!q||q.at>event.at)continue;
      const question=text(q);
      if(!question||correction.test(question))continue;
      const follow=/^(?:那|还有|然后|再查|再看看|上周呢|今天呢|昨天呢|为什么)/.test(question);
      const context=follow?byId.get(f.links[q.seq])?.question??"":"";
      const input={question,observed:body,previous:context,version:"",platform:/^[a-z][a-z0-9_-]{0,29}$/i.test(event.platform)?event.platform:"",source:"本机对话",consent:""};
      const traced={...input,flow:traces.get(event.seq)};
      const existing=same.get(fingerprint(traced));
      let x:Sample;
      if(existing&&reusable(existing)){existing.count++;x=existing}
      else{
        x={...traced,...emptyLabel,id:s.next++,count:1,created:new Date(event.at).toISOString(),reviewed:"",revision:1,incoming:true};
        s.samples.unshift(x);byId.set(x.id,x);same.set(fingerprint(x),x);
      }
      f.links[event.seq]=x.id;
      f.seen++;
    }
    f.links=Object.fromEntries(Object.entries(f.links).slice(-1000));
    f.checked=now;
  }catch{
    throw Error("暂时读不到本机 LOOP 对话，请检查数据库版本或稍后重试");
  }finally{db.close()}
}
