// Evaluated only in a per-task isolated world. References are document- and
// node-bound. The model never supplies selectors, URLs, JS or coordinates.
({ origin, action, query, research=false }) => {
  const blocked=reason=>({blocked:reason});
  if(location.origin!==origin)return blocked("网站已变化，请回到原页面");
  const unsafePath=/\/(direct|inbox|chat|messages?|notifications?|login|passport|signin|account|settings|pay|orders?|checkout|delete|submit|logout|oauth)(\/|$)/i;
  if(unsafePath.test(location.pathname))return blocked("请在官网处理当前页面后返回");
  const blockedNames=/发布|发送|删除|转发|分享|提交|保存|下单|付款|购买|支付|充值|授权|关注|点赞|评论|私信|邀请|退出|登录|绑定|切换账号|安装|下载|导出|启用|禁用|确认|同意|修改|编辑|上传|取消|退出|验证|\b(post|publish|submit|save|buy|send|pay|like|reply|follow|delete|log\s*out|sign|subscribe|confirm|download|install|edit|share|upload|accept|approve)\b/i;
  const nav=/^(首页|作品(管理|数据|分析|详情|列表)?|创作中心|内容(管理|数据|分析)?|数据(中心|分析|总览|详情)?|总览|概览|创作者中心|粉丝(分析|数据)?|流量(分析|来源)?|直播数据|视频(数据|分析|管理)?|笔记(数据|分析|管理)?|账号(数据|分析)?|播放量|曝光量|阅读量|详情|查看更多|展开|下一页|上一页|更多|筛选|排序|搜索|昨天|昨日|今天|今日|本周|上周|本月|上月|全部|全部作品|累计|最新|热门|最热|最近|近|前|过去|最近\s?\d+\s?[天日周月]|(?:近|过去)\s?\d+\s?[天日周月]|\d{1,3}|overview|content|next|previous|more|statistics|analytics|dashboard|search|last \d+ days|yesterday|today|all|sort|filter|views|reach|impressions)$/i;
  const excluded='[inert],[hidden],[aria-hidden=true],[role=dialog],[role=alertdialog],[role=chat],[data-testid*=message i],[class*=private-chat i],[class*=private-message i],[class*=comment-editor i],form:not([role=search]),[contenteditable=true],script,style,noscript,template';
  const visible=el=>el?.isConnected && el.getClientRects().length>0 &&
    el.checkVisibility({visibilityProperty:true,opacityProperty:true}) && !el.closest(excluded);
  const clean=s=>(s||"").replace(/\s+/g," ").trim().slice(0,180)
    .replace(/https?:\/\/\S+|[\w.+-]+@[\w.-]+\.\w+|(?:\d[\s-]*){11,}/gi,"…");
  const label=el=>clean(el.getAttribute("aria-label")||el.innerText||el.getAttribute("title")||el.getAttribute("placeholder"));
  const controls='a[href],button,input[type=search],select,[role=tab],[role=link],[role=button],[role=option],[role=menuitem]';
  const scopes=[document];
  const all=[];
  const host=node=>node.getRootNode().host||node.ownerDocument.defaultView.frameElement;
  for(const scope of scopes){
    if(!research && scope!==document && [...scope.querySelectorAll('header,[role=banner],[data-account-id]')].some(el=>
        visible(el) && (el.hasAttribute("data-account-id")||/账号|号\s*[:：]|UID|Account ID|Channel ID/i.test(el.innerText))))
      return blocked("嵌套页面存在其他账号标识，请人工核对");
    for(const el of scope.querySelectorAll('input[type=password],input[autocomplete=one-time-code],[class*=captcha],[data-testid=challenge],iframe[src*=captcha],[role=dialog],[role=alertdialog]')){
      if(el===document.body && el.classList.contains("risk-captcha-adapt") && !el.matches('[data-testid=challenge]'))continue;
      if(el.getClientRects().length && el.checkVisibility({visibilityProperty:true,opacityProperty:true}))
        return blocked("请先在网页处理验证或弹窗");
    }
    for(const el of scope.querySelectorAll("*")){
      if((el.shadowRoot||el.localName==="iframe")&&visible(el)){
        const child=el.shadowRoot||el.contentDocument;
        if(child && (el.shadowRoot||child.defaultView.origin===origin&&!unsafePath.test(child.location.pathname))){
          if(scopes.length>=32)return blocked("页面嵌套过多，请人工核对");
          scopes.push(child);
        }
      }
      if(all.length>=1500||!el.matches(controls+',h1,h2,h3,th,td,tr,li,p,article,[role=row],[role=heading],dt,dd,span,div')||!visible(el))continue;
      if(el.closest(controls) && !el.matches(controls))continue;
      if(!el.matches(controls) && el.children.length && !el.matches('td,h1,h2,h3,p,article,[role=row],li'))continue;
      if(!el.matches(controls) && el.children.length && el.querySelector(excluded))continue;
      all.push(el);
    }
  }
  const registry=globalThis.loopObservation??={nodes:new WeakMap(), next:1, document, path:location.href, epoch:crypto.randomUUID()};
  if(registry.document!==document||registry.path!==location.href){
    registry.document=document;registry.path=location.href;registry.epoch=crypto.randomUUID();registry.nodes=new WeakMap();
  }
  function describe(el){
    const name=label(el);
    if(!name)return;
    const role=el.getAttribute('role')||el.localName;
    let op="read";
    if(!el.matches(':disabled,[aria-disabled=true]')&&!blockedNames.test(name)){
      if(el.matches("input[type=search]")&&!el.readOnly)op="search";
      else if(el.matches("select")&&!el.multiple)op="select";
      else if(el.matches(controls)&&!el.closest("form")&&(nav.test(name)||el.matches("a[href]")&&research)){
        op="click";
        if(el.matches("a")){
          let u;
          try{u=new URL(el.href)}catch{return}
          if(u.origin!==origin || u.username||u.password||unsafePath.test(u.pathname)||el.hasAttribute("download")||
             el.target&&!["_self"].includes(el.target)||/delete|logout|submit|pay|unsubscribe|confirm/i.test(u.href))op="read";
        }
      }
    }
    const signature=[role,name,op,el.href||"",el.getAttribute("aria-selected"),el.getAttribute("aria-expanded")].join("\n");
    let rec=registry.nodes.get(el);
    if(!rec||rec.signature!==signature||rec.scope!==el.getRootNode()){
      rec={signature,ref:registry.next++,scope:el.getRootNode()};
      registry.nodes.set(el,rec);
    }
    const data={ref:rec.ref,role,name,op};
    if(op==="select"){
      data.options=Array.from(el.options).filter(o=>!o.matches(":disabled")&&nav.test(o.label)).slice(0,24).map(o=>clean(o.label));
      data.current=clean(el.selectedOptions[0]?.label);
    }
    if(el.matches('[aria-selected=true],[aria-current=true]'))data.selected=true;
    return {el,data};
  }
  const entries=all.map(describe).filter(Boolean);
  let scope;
  if(action){
    if(action.epoch!==registry.epoch)return {stale:true};
    const entry=entries.find(e=>e.data.ref===action.ref);
    if(action.kind==="scroll"){
      window.scrollBy({top:Math.floor(innerHeight*.8),behavior:"instant"});
      return {acted:true};
    }
    if(!entry)return {stale:true};
    const {el,data}=entry;
    if(action.kind==="inspect"){
      scope=el.closest("section,article,tr,li,[role=row]")||el.parentElement||el;
    }else{
      if(data.op!==action.kind||data.op==="read")return blocked("当前目标不允许自动操作");
      el.scrollIntoView({block:"center",behavior:"instant"});
      for(let node=el;node;node=host(node)){
        const r=node.getBoundingClientRect();
        const hit=node.getRootNode().elementFromPoint(r.x+r.width/2,r.y+r.height/2);
        if(!hit||!node.contains(hit))return blocked("目标被遮挡，请检查原网页");
      }
      if(describe(el)?.data.ref!==data.ref)return {stale:true};
      if(data.op==="click")el.click();
      if(data.op==="search"){
        if(!action.value||!query.includes(action.value)||action.value.length>80)return blocked("只能输入任务中明确指定的搜索词");
        const win=el.ownerDocument.defaultView;
        Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype,"value").set.call(el,action.value);
        el.dispatchEvent(new win.InputEvent("input",{bubbles:true,composed:true}));
        if(el.value!==action.value)return blocked("未能核对搜索词");
      }
      if(data.op==="select"){
        if(!data.options.includes(action.value))return {stale:true};
        const options=Array.from(el.options).filter(o=>clean(o.label)===action.value&&!o.disabled);
        if(options.length!==1)return {stale:true};
        el.selectedIndex=options[0].index;
        el.dispatchEvent(new el.ownerDocument.defaultView.Event("change",{bubbles:true,composed:true}));
        if(el.selectedIndex!==options[0].index)return blocked("未能核对所选条件");
      }
      return {acted:true};
    }
  }
  const inView=el=>{
    for(let node=el;node;node=host(node)){
      const r=node.getBoundingClientRect(),win=node.ownerDocument.defaultView;
      if(r.bottom<0||r.top>win.innerHeight||r.right<0||r.left>win.innerWidth)return false;
    }
    return true;
  };
  // Keep offscreen navigation available without crowding observed data out.
  const rows=scope?entries.filter(({el})=>scope.contains(el)):
    entries.filter(({el})=>inView(el)).concat(entries.filter(({el,data})=>data.op!=="read"&&!inView(el)));
  const items=rows.slice(0,100).map(e=>e.data);
  return {epoch:registry.epoch,items,more:rows.length>items.length,atEnd:scrollY+innerHeight>=document.documentElement.scrollHeight-2};
}
