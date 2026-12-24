import {Database} from "bun:sqlite";
import {test,expect} from "bun:test";
import {mkdtempSync,unlinkSync,rmdirSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {collect} from "./inbox";
import {dataset,fresh,update} from "./store";
import {priority,signal,current,replay,emptyLabel} from "./domain";

function fixture(){
  const dir=mkdtempSync(join(tmpdir(),"loop-test-"));
  const file=join(dir,"messages.db");
  const db=new Database(file);
  db.exec("CREATE TABLE message(thread_id TEXT, role TEXT, text TEXT, refs TEXT, at INTEGER);CREATE TABLE thread(id TEXT,memory_account TEXT);CREATE TABLE account(id TEXT,platform TEXT);INSERT INTO thread VALUES('a','x'),('b',null);INSERT INTO account VALUES('x','xhs')");
  const s=fresh("test");
  let time=Date.now();
  const send=(role:string,text:string,tid="a",refs="{}",at=++time)=>db.query("INSERT INTO message VALUES(?,?,?,?,?)").run(tid,role,text,refs,at);
  return {s,send,db,poll:(mode:Parameters<typeof collect>[1]="poll")=>collect(s,mode,file,time),
    [Symbol.dispose](){db.close();unlinkSync(file);rmdirSync(dir)}};
}
test("只为此前已收集且时间与回答均对应的样本补齐迟到的调用记录",()=>{
  using f=fixture();f.poll("start");
  f.send("user","问题一");f.send("loop","原回答");f.send("user","问题二");f.send("loop","另一个回答");f.poll();
  f.db.exec(`ALTER TABLE message ADD COLUMN id TEXT;
    UPDATE message SET id=CAST(rowid AS TEXT);
    UPDATE message SET text='记录已变更' WHERE id='4';
    CREATE TABLE chat_trace(id INTEGER PRIMARY KEY,thread_id TEXT,message_id TEXT,tools TEXT,patches TEXT);
    INSERT INTO chat_trace(thread_id,message_id,tools,patches) SELECT 'a',id,'[{"name":"get_account"}]','{}' FROM message WHERE role='loop'`);
  f.poll();
  expect(f.s.samples[0].flow).toBeUndefined();
  expect(f.s.samples[1].flow).toMatchObject({partial:true,steps:[{id:"get_account"}]});
  expect(f.s.samples).toHaveLength(2);
});
test("开启后只读新回答，跨话题配对，重复轮询不重复录入",()=>{
  using f=fixture();
  f.send("user","旧问题");f.send("loop","旧回答");f.poll("start");
  expect(f.s.samples).toBeEmpty();
  f.send("user","昨天涨粉数");f.send("user","乙提问","b");f.poll();
  expect(f.s.samples).toBeEmpty();
  f.send("loop","主页目前有 1230 名粉丝。");f.send("loop","操作失败","b");f.poll();f.poll();
  const [b,a]=f.s.samples;
  expect(f.s.samples.length).toBe(2);
  expect(a).toMatchObject({question:"昨天涨粉数",platform:"xhs",train:false,consent:"",incoming:true});
  expect(signal(a,current(f.s))).toBe("可能答偏");
  expect(signal(b,current(f.s))).toBe("疑似失败");
  f.send("user","我问的是昨天净增");f.poll();
  expect(a.correction).toBe("我问的是昨天净增");
  expect(priority(a,current(f.s))).toBeGreaterThan(priority(b,current(f.s)));
  expect(dataset(f.s,"train")).toBeEmpty();
  f.send("loop","纠正后的答案");f.poll();expect(f.s.samples.length).toBe(2);
});
test("跳过附件、系统通知及高敏内容，自动屏蔽联系方式",()=>{
  using f=fixture();f.poll("start");
  for(const q of ["验证码 123456","（系统通知）请重试","密码 1234"]){f.send("user",q);f.send("loop","自动跳过")}
  f.send("user","附件问答","a",'{"meta":{"files":["foo"]}}');f.send("loop","附件总结");
  f.send("user","看看小红书 @某人 13812345678");f.send("loop","请联系 test@example.org");f.poll();
  expect(f.s.samples.length).toEqual(1);
  expect(f.s.samples[0]).toMatchObject({question:"看看小红书 [账号] [号码]",observed:"请联系 [邮箱]"});
});
test("首次显式补看一周，支持暂停、恢复及连问，不补收暂停期间的内容",()=>{
  using f=fixture();
  f.send("user","更早","a","{}",Date.now()-8*86400000);f.send("loop","旧回答","a","{}",Date.now()-8*86400000);
  f.send("user","我小红书的粉丝数");f.send("loop","当前一百名");
  f.send("user","那昨天呢？");f.send("loop","尚无数据");f.poll("week");
  expect(f.s.samples).toHaveLength(2);
  expect(f.s.samples[0].previous).toEqual("我小红书的粉丝数");
  expect(replay(f.s.samples[0],current(f.s)).route).toBe("trend");
  f.poll("pause");f.send("user","暂停");f.send("loop","暂停");f.poll();f.poll("start");
  expect(f.s.samples.length).toBe(2);
  f.send("user","我小红书的粉丝数");f.send("loop","当前一百名");f.poll();
  expect(f.s.samples[1].count).toBe(2);
  expect(f.s.samples.length).toBe(2);
});
test("快捷反馈不把原回答当成训练答案，用户纠正后重新排队",()=>{
  using f=fixture();f.poll("start");
  f.send("user","问");f.send("loop","答");f.poll();
  update(f.s,{type:"label",id:1,revision:1,label:{...emptyLabel,status:"accepted",reviewer:"1",reason:"人工确认原回答正确"}},"test");
  expect(dataset(f.s,"regression")).toHaveLength(0);
  f.send("user","不对，我是说另一个");f.poll();
  expect(f.s.samples[0].status).toBe("pending");
  expect(()=>update(f.s,{type:"label",id:1,revision:3,label:{...emptyLabel,status:"accepted",reviewer:"1",reason:"纠正",answer:"重新给出结果",train:true}},"test")).toThrow("授权");
});
