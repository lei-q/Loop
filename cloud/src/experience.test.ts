import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { experienceServer } from "./experience.ts";

test("匿名统计：拒绝原文、校验字段、重复重试只算一次，汇总需凭据且到期清除",async()=>{
  let day=21000;
  const token="test.only.not.for.any.deployment";
  const server=experienceServer(":memory:",token,()=>day*86400000);
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  try{
    const addr=server.address();
    assert.ok(addr && typeof addr!=="string");
    const url="http://127.0.0.1:"+addr.port+"/v1/experience";
    const post=async(data:unknown)=>(await fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(data)})).status;
    const summary=async()=>await (await fetch(url+"/summary",{headers:{Authorization:"Bearer "+token}})).json();
    const row={key:"phone.done",count:2,ms:300,cents:2};
    const packet={schema:1,version:"0.2.32",day,batch:"a".repeat(32),rows:[row]};
    assert.equal((await fetch(url+"/summary")).status,401);
    for(const input of [{...packet,text:"private"},{...packet,day:day-9},{...packet,version:"private"},
      {...packet,rows:[{...row,account:"ABC"}]},{...packet,rows:[{...row,count:-1}]},
      {...packet,rows:[{...row,key:"custom.plugin"}]},{...packet,rows:[row,row]}]){
      assert.equal(await post(input),422);
    }
    assert.deepEqual(await summary(),[]);
    assert.equal(await post(packet),204);
    assert.equal(await post(packet),204);
    assert.equal(await post({...packet,batch:"b".repeat(32)}),204);
    assert.deepEqual(await summary(),[{day,version:packet.version,key:row.key,count:4,ms:600,cents:4}]);
    day+=30;
    assert.deepEqual(await summary(),[]);
  }finally{server.close();}
});
