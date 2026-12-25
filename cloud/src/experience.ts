import { createServer, type IncomingMessage } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { validBatch } from "./experience-schema.ts";

const DAY=86400000;
const LIMIT=16384;

export function experienceServer(file:string,token:string,now:()=>number=Date.now) {
  if(token.trim().length<24)throw Error("请配置独立的调试台读取凭据，至少 24 个字符");
  const db=new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS seen(batch TEXT PRIMARY KEY,day INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS counts(day INTEGER,version TEXT,key TEXT,n INTEGER,ms INTEGER,cents INTEGER,
      PRIMARY KEY(day,version,key));`);
  const add=db.prepare(`INSERT INTO counts VALUES(?,?,?,?,?,?) ON CONFLICT(day,version,key)
    DO UPDATE SET n=n+excluded.n,ms=ms+excluded.ms,cents=cents+excluded.cents`);
  const seen=db.prepare("INSERT OR IGNORE INTO seen VALUES(?,?)");
  const read=db.prepare("SELECT day,version,key,n AS count,ms,cents FROM counts ORDER BY day DESC,version,key LIMIT 20000");
  let last=-1;
  function prune(day:number){
    if(day===last)return;
    db.prepare("DELETE FROM counts WHERE day<?").run(day-29);
    db.prepare("DELETE FROM seen WHERE day<?").run(day-29);
    last=day;
  }
  // Keep a short in-memory budget only. No IP or client metadata goes to storage.
  const rates=new Map<string,number>();
  let minute=0;
  function allowed(req:IncomingMessage) {
    const cur=Math.floor(now()/60000);
    if(cur!==minute){minute=cur;rates.clear();}
    const ip=req.socket.remoteAddress??"";
    const n=rates.get(ip)??0;
    if(n>=600||(!n&&rates.size>=4096))return false;
    rates.set(ip,n+1);return true;
  }
  const server=createServer(async(req,res)=>{
    const send=(status:number,data?:unknown)=>{
      res.writeHead(status,{"content-type":"application/json","cache-control":"no-store"});
      res.end(data===undefined?undefined:JSON.stringify(data));
    };
    try{
      if(req.method==="GET"&&req.url==="/v1/experience/summary"){
        if(req.headers.authorization!=="Bearer "+token)return send(401);
        prune(Math.floor(now()/DAY));
        return send(200,read.all());
      }
      if(req.method!=="POST"||req.url!=="/v1/experience")return send(404);
      if(!allowed(req))return send(429);
      if(req.headers["content-type"]?.split(";")[0]!=="application/json")return send(415);
      const chunks:Buffer[]=[];
      let bytes=0;
      for await (const chunk of req) {
        bytes+=chunk.length;
        if(bytes>LIMIT)return send(413);
        chunks.push(chunk);
      }
      let batch:unknown;
      try { batch=JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { return send(400); }
      const day=Math.floor(now()/DAY);
      if(!validBatch(batch,day)||batch.day<day-6)return send(422);
      prune(day);
      db.exec("BEGIN IMMEDIATE");
      try{
        if(seen.run(batch.batch,batch.day).changes){
          for(const row of batch.rows)add.run(batch.day,batch.version,row.key,row.count,row.ms,row.cents);
        }
        db.exec("COMMIT");
      }catch(e){db.exec("ROLLBACK");throw e;}
      return send(204);
    }catch{return send(500);}
  });
  const timer=setInterval(()=>prune(Math.floor(now()/DAY)),3600000);
  timer.unref();
  server.once("close",()=>{clearInterval(timer);db.close();});
  server.requestTimeout=15000;
  return server;
}
