import {useState} from "react";
import type {Ctx} from "../LoopApp";
import {AccountEntry,useAccount} from "../ui/Account";
import {Logo} from "../ui/Logo";
import {platformName} from "../ui/Platform";
import {Icon,type IconName} from "../ui/icons";

const paths=[
  ["write","写第一篇草稿","有想法就能开始，无需接入手机","chat"],
  ["read","分析已有账号","登录平台，查看作品和互动数据","database"],
  ["run","安排日常运营","接入手机，选择任务和执行时间","today"],
  ["devices","管理多部手机","连接、查看设备和接管画面","phone"],
  ["sample","用示例体验","从一条热门评论找到下篇选题","spark"],
] as const;
type Path=typeof paths[number][0];

function draftKey(user?:string){ return "loop.firstNote."+(user?"user."+encodeURIComponent(user):"local"); }

export function SavedNote({ctx,create=false}:{ctx:Ctx;create?:boolean}){
  const account=useAccount();
  const key=draftKey(account?.username);
  const saved=sessionStorage.getItem(key)||localStorage.getItem(key);
  if(!saved&&!create)return null;
  return <button className="btn sm" title={saved?.slice(0,100)} onClick={()=>ctx.go({page:"first",tab:"write"})}>{saved?"继续本机草稿":"写本机草稿"}</button>;
}

export function GettingStarted({ctx,connect,dragWindow}:{ctx:Ctx;connect:()=>void;dragWindow:React.MouseEventHandler}){
  const account=useAccount();
  const key=draftKey(account?.username);
  const goal=key+":goal";
  const [path,setPath]=useState<Path>(()=>paths.find(([id])=>ctx.nav.tab!=="write"&&id===sessionStorage.getItem(goal))?.[0]??"write");
  const show=(p:Path)=>{sessionStorage.setItem(goal,p);setPath(p)};
  const [site,select]=useState(()=>sessionStorage.getItem(goal+".site")??"");
  // Keep the original alongside an unsaved edit, even across navigation.
  const base=key+":base";
  const [saved,remember]=useState(()=>sessionStorage.getItem(base)??localStorage.getItem(key)??"");
  const [conflict,setConflict]=useState(()=>(localStorage.getItem(key)??"")!==saved);
  const [text,edit]=useState(()=>sessionStorage.getItem(key)??saved);
  const [failure,fail]=useState("");
  const change=(value:string)=>{
    edit(value);fail("");
    try{
      if(value===saved){sessionStorage.removeItem(key);sessionStorage.removeItem(base)}
      else{sessionStorage.setItem(base,saved);sessionStorage.setItem(key,value)}
    }catch{fail("无法暂存，请复制后再离开。")}
  };
  const save=()=>{
    try{
      if((localStorage.getItem(key)??"")!==saved){setConflict(true);return}
      if(text.trim()) localStorage.setItem(key,text);
      else localStorage.removeItem(key);
      sessionStorage.removeItem(key);sessionStorage.removeItem(base);
      remember(text);fail("");
    }catch{fail("保存失败，请检查本机存储空间，离开前先复制草稿。")}
  };
  const sample="周末早午餐，换一种吃法\n\n同一份酱汁，周六配烤蔬菜，周日拌面，剩下的装进周一的早餐卷。你最想先看哪一种做法？";
  return <div className="first-workspace fr-intents">
    <header className="fr-header" onMouseDown={dragWindow}>
      <div className="fr-identity"><Logo size={26}/><h1>今天想做什么？</h1><AccountEntry ctx={ctx}/></div>
      <button className="btn sm gh" onClick={()=>ctx.go({page:"chat"})}>先和 Loop 聊聊</button>
      <button className="btn sm gh" onClick={()=>ctx.go({page:"today"})}>进入今天</button>
    </header>
    <div className="fr-grid">
      <nav aria-label="选择第一件事">{paths.map(([id,name,detail,icon])=>
        <button key={id} aria-pressed={path===id} onClick={()=>show(id)}>
          <Icon name={icon as IconName} size={21}/><span><b>{name}</b><small>{detail}</small></span>
        </button>)}</nav>
      <section className="fr-panel">
        {path==="write"?<>
          <h2>先记下想法</h2>
          <p>保存到本机后，可以从「今天」继续。带入对话后由你决定是否发送。</p>
          <textarea aria-label="本机草稿" className="input" value={text} onChange={e=>change(e.target.value)}
            placeholder="想写给谁看？分享什么故事，或者贴一段已有的文案…" />
          {conflict&&<div role="alert">其他窗口已更改本机副本。当前编辑已保留，请先复制需要的内容。
            <button className="btn sm" onClick={()=>{
              if(!confirm("用最新本机副本替换当前编辑？"))return;
              const latest=localStorage.getItem(key)??"";
              sessionStorage.removeItem(key);sessionStorage.removeItem(base);
              remember(latest);edit(latest);setConflict(false);fail("");
            }}>载入最新副本</button>
          </div>}
          <div role="status">{failure || (text===saved && saved?"已保存到本机 · 未发布":text?"未保存 · 当前窗口暂存":"可先看左边的示例")}</div>
          <div className="row2">
            <button className="btn pri" disabled={conflict||!text.trim()||text===saved} onClick={save}>保存草稿</button>
            <button className="btn" disabled={!text.trim()} onClick={()=>ctx.openChat({
              key:"first-write."+crypto.randomUUID(),title:"一起写一篇帖子",evidence:"本机草稿 · 尚未发布",
              prompt:"帮我润色以下内容，只给我草稿，不执行外部操作。\n\n"+text
            },"full")}>带入对话润色</button>
            {saved&&!conflict&&<button className="plain" onClick={()=>{
              if(confirm("移除本机保存的这份草稿？保留编辑框内容。")){
                if(localStorage.getItem(key)!==saved){setConflict(true);return}
                localStorage.removeItem(key);remember("");fail("");
                sessionStorage.setItem(base,"");sessionStorage.setItem(key,text);
              }
            }}>移除本机副本</button>}
          </div>
        </>:path==="sample"?<>
          <h2>小鹿的厨房 · 示例账号</h2>
          <p>《周末早午餐》获得 2,406 次互动，是平时的 4.2 倍。这是模拟数据。</p>
          <blockquote>“看饿了！求酱汁配方”</blockquote>
          <b>下篇可以试试「一份酱汁，搭配三种早餐」</b>
          <p>从读者的具体问题起笔。写完后可以保存在本机，示例不会触发发布。</p>
          <div><button className="btn pri" onClick={()=>{change(text?text+"\n\n"+sample:sample);show("write")}}>{text?"追加示例到草稿":"试着改写示例"}</button></div>
        </>:path==="read"?<>
          <h2>从已有账号开始</h2><p>只想看创作者后台数据，优先使用浏览器。需要读取手机里的评论、接管 App 或安排手机任务，可连接安卓手机。</p>
          <div className="row2">
            {!!ctx.browser.data?.sites.length&&<label>平台　<select value={site} onChange={e=>{select(e.target.value);sessionStorage.setItem(goal+".site",e.target.value)}}>
              <option value="">查看全部平台</option>
              {ctx.browser.data.sites.map(s=><option key={s.id} value={s.id}>{platformName(s.id)}</option>)}
            </select></label>}
            <button className="btn pri" onClick={()=>ctx.go({page:"browser",focus:site||undefined,tab:"analyze"})}>用浏览器添加账号</button>
            <button className="btn" onClick={connect}>连接安卓手机</button></div>
        </>:<>
          <h2>{path==="run"?"选择平台，再安排日常工作":"接入第一部设备"}</h2>
          <p>{path==="run"?"连接手机后登录社媒账号。你可以核对任务、执行时间和每次工作量，再决定是否开启。":"可用 USB 数据线、Wi-Fi 或云手机。只管理设备时，无需先登录社媒账号。"}</p>
          <div><button className="btn pri" onClick={()=>path==="run"?connect():ctx.go({page:"phones"})}>{path==="run"?"开始连接手机":"进入手机管理"}</button></div>
        </>}
      </section>
    </div>
  </div>;
}
