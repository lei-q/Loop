import {validSummary,type Daily} from "../../../cloud/src/experience-schema.ts";
export type Report={status:"connected"|"offline"|"unconfigured"|"demo";rows:Daily[]};

// Only the loopback server holds this credential. The browser supplies no URL.
export async function summary(base=process.env.LOOP_EXPERIENCE_ORIGIN,token=process.env.LOOP_EXPERIENCE_READ_TOKEN):Promise<Report>{
  if(!base||!token)return {status:"unconfigured",rows:[]};
  try {
    const url=new URL(base);
    if(url.username||url.password||url.pathname!=="/"||url.search||url.hash||
       !(url.protocol==="https:"||url.protocol==="http:"&&url.hostname==="127.0.0.1"))throw Error();
    const req=await fetch(url.origin+"/v1/experience/summary",{
      headers:{Authorization:"Bearer "+token},redirect:"error",signal:AbortSignal.timeout(6000),
    });
    if(!req.ok)throw Error();
    const data:unknown=await req.json();
    if(!validSummary(data))throw Error();
    return {status:"connected",rows:data};
  }catch{return {status:"offline",rows:[]};}
}
