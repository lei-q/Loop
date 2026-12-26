// Only public UI fields. No cookies, private APIs or page-wide text returned.
async (catalog, {platform, op, origin, path, expected, title, body, video, count, keys, media}) => {
  const a = catalog[platform];
  const visible = el => el && el.isConnected && el.getClientRects().length &&
    el.ownerDocument.defaultView.getComputedStyle(el).visibility === "visible" &&
    (!el.checkVisibility || el.checkVisibility({opacityProperty:true,visibilityProperty:true}));
  const all = (base, selectors) => [...base.querySelectorAll(selectors)].filter(visible);
  const text = el => (el?.innerText || "").trim();
  const clean = s => s.trim().replace(/^@/,"");
  const state = status => ({status, identity:""});
  if (!a || !document.body || document.readyState === "loading") return state("loading");
  if (document.documentURI.startsWith("chrome-error:")) return state("network");
  const weibo=platform==="weibo" && origin==="https://weibo.com" && location.origin==="https://www.weibo.com";
  // A Bilibili space is an identity source only, never a creator action target.
  const space=platform==="bilibili" && location.origin==="https://space.bilibili.com";
  if (space && (op!=="probe" || origin!=="https://member.bilibili.com")) return state("unknown");
  if (location.origin !== origin && !weibo && !space) {
    if(platform==="weibo"&&location.origin==="https://passport.weibo.com")return state("expired");
    if(platform==="youtube" && location.origin==="https://accounts.google.com" && /signin|ServiceLogin/i.test(location.pathname))return state("expired");
    return state("unknown");
  }
  if (/\/(login|signin|passport|accounts\/login)\b/i.test(location.pathname)
    || all(document,'input[type=password], [class*=login-qrcode], [class*=login-container], [data-testid="loginButton"]').length
    || all(document,'button,a,h1,h2,h3,[role=button]').some(el =>
      !el.closest("article,[role=feed],[role=comment]") &&
      /^(扫码登录|验证码登录|立即登录|请先登录|登录|重新登录|Log in|Sign in|Log in to continue)$/i.test(text(el)) &&
      !(platform==="xhs" && el.matches("a") && !el.closest('[role=dialog]') && all(document,a.accountCard).length))) return state("expired");
  // Bilibili applies risk-captcha-adapt to the entire creator shell even when
  // no challenge is shown. Keep blocking actual widgets and challenge frames.
  if (all(document,'[class*="captcha"],iframe[src*="captcha"],[data-testid="challenge"]').some(el=>
    !(platform==="bilibili" && el===document.body && el.classList.contains("risk-captcha-adapt")
      && !el.matches('[data-testid="challenge"]') && [...el.classList].every(c=>!c.includes("captcha")||/^risk-captcha-adapt(-pc)?$/.test(c)))
  )) return state(op==="probe" && (platform==="bilibili" || platform==="channels") ? "challenge" : "unknown");
  const ids = new Set();
  function add(s) {
    const id=clean(s||"");
    if((platform==="weibo" || platform==="bilibili")&&!/^\d+$/.test(id))return;
    if (/^[\p{L}\p{N}_.-]{1,60}$/u.test(id) && !/^(login|accounts|settings|profile\.php|home|me|studio|explore)$/i.test(id)) ids.add(id);
  }
  // A visitor can open anybody's /u/ page. Require the owner's edit control.
  if (platform==="weibo" && all(document,'button,a,[role=button]').some(el=>
      /^(编辑个人资料|编辑资料|编辑个人信息)$/.test(text(el))&&!el.closest('article,[role=feed]'))) {
    add(location.pathname.match(a.profile)?.[1]);
  }
  if (a.channelPath && all(document,"ytcp-navigation-drawer,ytcp-account-button").length) add(location.pathname.match(a.profile)?.[1]);
  const selfSelector=space ? a.spaceSelf : a.avatarLink ? a.self+","+a.avatarLink : a.self;
  const outsideAccount="article,[role=feed],[role=search],[class*=Feed_body],[role=comment]"+
    (platform==="channels" ? ",[role=dialog],.changeAccount-dialog" : "");
  for (const el of all(document,selfSelector)) {
    if(el.closest(outsideAccount))continue;
    if (el.matches('a[href]')) {
      const u = new URL(el.href, location.href);
      if(platform==="bilibili" && u.origin!=="https://space.bilibili.com")continue;
      if(u.origin!==origin && !(u.protocol==="https:" && !u.port && a.profileHosts?.includes(u.hostname)))continue;
      add(platform==="facebook" && u.pathname==="/profile.php" ? u.searchParams.get("id") : u.pathname.match(a.profile)?.[1]);
    } else {
      add(text(el).replace(/^(小红书号|抖音号|快手号|视频号|UID|ID)(?:\s*[:：]\s*|\s+)/i,""));
    }
  }
  // The Channels home card splits the label and the ID across two lines.
  // Never use nicknames or other entries from the switch-account dialog.
  const finderCards=a.finderCard ? all(document,a.finderCard)
    .filter(el=>!el.closest(outsideAccount)) : [];
  for(const card of finderCards){
    for(const wrap of all(card,".finder-uniq-id-wrap")){
      if(/^视频号\s*ID\s*[:：]/i.test(text(wrap))){
        for(const id of all(wrap,".finder-uniq-id"))add(text(id));
      }
    }
  }
  // Some creator centres show the ID only in a signed-in header, next to the avatar.
  const headers='header,.account-info,.creator-info,.user-info,[data-testid="account-menu"]';
  for (const el of space ? [] : all(document,a.accountCard ? headers+","+a.accountCard : headers)) {
    if (el.closest(outsideAccount)) continue;
    for (const line of text(el).split("\n")) {
      const m=line.trim().match(/^(小红书账号|小红书号|抖音号|快手号|视频号|UID|Account ID|Channel ID)\s*[:：]\s*@?([\p{L}\p{N}_.-]{1,60})$/iu);
      if(m && (m[1]===a.idLabel || m[1]===a.alternateLabel))add(m[2]);
    }
  }
  if (ids.size>1) return state("ambiguous");
  if (!ids.size && !space && a.creatorAvatar && op==="probe" && all(document,a.creatorAvatar)
      .some(el=>!el.closest(outsideAccount) && new URL(el.href).origin==="https://space.bilibili.com"))return state("needsSpace");
  if (!ids.size) return state("unknown");
  const identity=[...ids][0];
  if (expected && clean(expected)!==identity) return state("mismatch");
  const ok={status:"online",identity};
  if (op==="probe") {
    // A display name is a suggestion for the local label, never proof of identity.
    const nameSelector=space && location.pathname.match(a.profile)?.[1]===identity ? a.spaceName :
      finderCards.length===1 ? ".finder-nickname" : a.avatarLink || a.displayName;
    if (nameSelector) {
      const names=new Set(all(finderCards[0]||document,nameSelector).filter(el=>!el.closest(outsideAccount))
        .filter(el=>!a.avatarLink || new URL(el.href).pathname.match(a.profile)?.[1]===identity)
        .map(el=>a.avatarLink ? el.title.trim() : text(el))
        .filter(s=>s && s.length<=60 && !/[\p{Cc}\p{Cf}]/u.test(s) && !/^(我的主页|个人主页|我的微博|我|个人中心)$/.test(s)));
      if(names.size===1)ok.displayName=[...names][0];
    }
    return ok;
  }
  if (!expected) return state("unknown");
  if (op==="metrics") {
    const candidates=new Map();
    const number=/^(?:\d{1,3}(?:[,，]\d{3})+|\d{1,15})(?:\.\d+)?\s*(?:万|亿|[KMBkmb]|%|秒|分钟|s)?$/;
    // Account totals and period-specific analytics must never share a sample.
    // The navigation still identifies us when viewing another Weibo profile.
    const profile = platform==="weibo" && location.pathname.match(a.profile)?.[1];
    if(profile && profile!==identity) return {...ok,metrics:{},period:""};
    if(a.totals && (platform==="xhs" || profile===identity)){
      const totals=new Map();
      const labels=new Map([
        ["关注","关注"],["关注数","关注"],["粉丝","粉丝"],["粉丝数","粉丝"],
        ["获赞","获赞"],["获赞数","获赞"],["获赞与收藏","获赞与收藏"],
        ["获赞与收藏数","获赞与收藏"],["获赞和收藏","获赞与收藏"],["微博","微博数"]
      ]);
      for(const item of all(document,a.totals)){
        if(item.closest(outsideAccount+",aside,[class*=recommend i],[class*=comment i]"))continue;
        const raw=text(item);
        if(/\d\s+\d/.test(raw))continue;
        const parts=raw.replace(/[\s:：]/g,"");
        const pair=parts.match(/^([\d.,，]+[万亿kKmM]?)([\u4e00-\u9fff]+)$/)
          || parts.match(/^([\u4e00-\u9fff]+?)([\d.,，]+[万亿kKmM]?)$/);
        if(!pair)continue;
        const [value,label]=number.test(pair[1])?[pair[1],pair[2]]:[pair[2],pair[1]];
        const key=labels.get(label);
        if(!key || !keys.includes(key) || !number.test(value))continue;
        totals.set(key,totals.has(key)&&totals.get(key)!==value?null:value);
      }
      const metrics=Object.fromEntries([...totals].filter(([,v])=>v!==null));
      if(Object.keys(metrics).length)return {...ok,metrics,overview:true,period:"当前累计"};
    }
    for(const card of all(document,a.cards)){
      if(card.closest(outsideAccount))continue;
      const parts=text(card).split(/\n/).map(v=>v.trim()).filter(Boolean);
      if(parts.length>8) continue;
      let labels=parts.filter(v=>keys.includes(v)), values=parts.filter(v=>number.test(v));
      if(parts.length===1){
        const m=parts[0].match(/^(.+?)\s*[:：]\s*(.+)$/);
        if(m && keys.includes(m[1]) && number.test(m[2])) {labels=[m[1]];values=[m[2]];}
      }
      if(labels.length!==1)continue;
      if(values.length>1){
        const primary=all(card,'[data-testid="metric-value"],.data-value,.indicator-value,.metric-value,.main-value')
          .filter(el=>!el.closest('.trend,.compare,.change,[class*=delta]')).map(text).filter(v=>number.test(v));
        if(primary.length===1)values=primary;
      }
      const key=labels[0];
      candidates.set(key,candidates.has(key)||values.length!==1 ? null : values[0]);
    }
    const metrics=Object.fromEntries([...candidates].filter(([,v])=>v!==null));
    const period=all(document,'[data-testid="date-range"],.date-range,.time-range,.date-picker .selected')
      .map(text).find(s=>s.length<60 && /天|日|周|月|day|week|month|\d{4}[-/]/i.test(s));
    return {...ok,metrics,period:period||""};
  }
  if(op==="links"){
    const links=[];
    for(const box of all(document,a.result)){
      const success=text(box).split("\n").some(line=>/^(发布成功|投稿成功|已发布|发布完成|published|(?:your )?(?:post|video) (?:was sent|has been shared|published)|shared your post)[.!！。]?$/i.test(line.trim()));
      const norm=t=>t.trim().replace(/\s+/g," ");
      const match=title && text(box).split("\n").some(t=>norm(t)===norm(title));
      if(!match&&!success)continue;
      for (const el of all(box,'a[href],input[readonly]')) {
        const href=el.href||el.value;
        if(href && href.length<=1024)links.push({href,success,match:!!match});
        if(links.length>=30)return {...ok,links};
      }
    }
    return {...ok,links};
  }
  const unrelated=/\/(direct|messages?|inbox|chat|settings|edit-profile|comments?|notifications?)\b/i;
  if(!path || (path!=="/" && location.pathname!==path && !location.pathname.startsWith(path.replace(/\/$/,"")+"/")) ||
     unrelated.test(location.pathname))return state("notComposer");
  // Keep identity discovery in the top document. Descendants never establish the account.
  // Carry ancestry across both kinds of boundary, including exclusions on the host.
  const parent = node => node.getRootNode().host || node.ownerDocument.defaultView.frameElement;
  function inside(el,root) {
    for(let node=el;node;node=parent(node))if(root.contains(node))return true;
    return false;
  }
  function outside(el) {
    for(let node=el;node;node=parent(node)){
      if(node.closest('[inert],[aria-hidden=true],[role=chat],[role=comment],[data-testid*=reply i],[data-testid*=message i],[class*=private-chat i],[class*=comment-editor i],[class*=profile-edit i]'))return true;
    }
    return false;
  }
  const scopes=[document];
  for(const scope of scopes){
    for(const el of scope.querySelectorAll("*")){
      if(!(el.shadowRoot || el.localName==="iframe") || !visible(el) || outside(el))continue;
      const child=el.shadowRoot || el.contentDocument;
      if(!child)continue;
      if(!el.shadowRoot && (child.defaultView.origin!==location.origin || unrelated.test(child.location.pathname)))continue;
      if(scopes.length>=64)return {...state("notComposer"),reason:"complex"};
      if(all(child,'input[type=password],[class*=captcha],iframe[src*=captcha],[data-testid=challenge],[class*=login-qrcode]').length)
        return state("challenge");
      // A nested signed-in header may refer to a different profile. Never infer identity from it.
      if(all(child,selfSelector).length || all(child,headers).some(h=>/账号|号\s*[:：]|UID|Account ID|Channel ID/i.test(text(h))))
        return state("ambiguous");
      scopes.push(child);
    }
  }
  const roots=scopes.flatMap(scope=>all(scope,a.root)).filter(el=>!outside(el)&&(!a.dialog||a.dialog.test(text(el))));
  if(roots.some(el=>!roots.every(other=>inside(el,other)||inside(other,el))))return {...state("notComposer"),reason:"multiple"};
  if (!roots.length) return {...state("notComposer"),reason:"missing"};
  function fields(selector,hidden=false){
    if(!selector)return [];
    return scopes.flatMap(scope=>[...scope.querySelectorAll(selector)])
      .filter(el=>roots.some(root=>inside(el,root))&&!outside(el)&&!el.matches(':disabled,[aria-disabled=true],[aria-readonly=true]')&&!el.readOnly&&(hidden||visible(el)));
  }
  const fileInputs=fields(a.file,true).filter(el=>el.type==="file");
  const files=fileInputs.filter(el=>!el.files.length&&(count<=1||el.multiple)
      && (video ? /video|\.mp4|\.mov/i : /image|\.png|\.jpg|\.jpeg|\.webp/i).test(el.accept|| (platform==="youtube"?"video":"")));
  const titles=fields(a.title), editors=fields(a.editor);
  function value(el){
    if(!el)return "";
    // Chromium inserts a single filler <br> into each blank editable block.
    // innerText counts it twice between paragraphs. Preserve intentional blank lines.
    if(el.isContentEditable && el.querySelector(":scope > div:has(> br:only-child)")){
      let out="";
      for(const node of el.childNodes){
        if(node.nodeName==="DIV"){
          if(node.previousSibling)out+="\n";
          if(!(node.childNodes.length===1 && node.firstChild.nodeName==="BR"))out+=node.innerText;
        } else out+=node.nodeName==="BR"?"\n":node.innerText??node.textContent;
      }
      return out;
    }
    return (el.value ?? el.innerText ?? "").replace(/\r\n?/g,"\n");
  }
  const empty=el=>!value(el).trim();
  const cleanDraft=editors.length<=1 && titles.length<=1 && [...editors,...titles].every(empty);
  const noFiles=fileInputs.every(el=>!el.files.length);
  if(op==="upload")return cleanDraft && noFiles && files.length===1?files[0]:null;
  if(op==="ready")return {...ok,ready:cleanDraft && noFiles && (count?files.length===1:editors.length===1),
    reason:!cleanDraft||!noFiles?"occupied":count&&files.length!==1?"file":editors.length!==1?"editor":""};
  const description=!a.title&&title?[title,body].filter(Boolean).join("\n\n"):body;
  if(op==="verify"){
    const selected=fileInputs.flatMap(el=>Array.from(el.files));
    const agrees=selected.length===media.length && selected.every((file,i)=>file.name===media[i].name&&file.size===media[i].size);
    const failed=fields('[role=alert],.upload-error,[data-upload-status=error]').some(el=>/上传失败|上传出错|upload failed/i.test(text(el))||el.dataset.uploadStatus==="error");
    const pending=fields('progress,[role=progressbar],[data-upload-status=uploading]').some(el=>{
      const current=el.getAttribute("aria-valuenow")??el.getAttribute("value");
      return current===null || Number(current)<Number(el.getAttribute("aria-valuemax")??el.getAttribute("max")??(el.localName==="progress"?1:100));
    });
    const uploaded=fields('[data-upload-status=done],[data-upload-status=success],.upload-success').length;
    return {...ok,title:!title||!a.title||(titles.length===1 && value(titles[0])===title.replace(/\r\n?/g,"\n")),
      body:!description||(editors.length===1 && value(editors[0])===description.replace(/\r\n?/g,"\n")),
      upload:!media.length?"none":failed?"failed":selected.length&&!agrees?"mismatch":pending?"pending":
        uploaded===media.length&&agrees?"complete":agrees?"selected":"unknown"};
  }
  if(!cleanDraft)return {...ok,title:false,body:false,occupied:true};
  if(op!=="fill"||editors.length!==1||titles.length>1)return state("notComposer");
  const editor=editors[0], titleBox=titles[0];
  if(titleBox && !roots.some(root=>inside(titleBox,root)&&inside(editor,root)))return state("notComposer");
  function set(el,value) {
    if (!el || !value || !visible(el) || !empty(el)) return false;
    const doc=el.ownerDocument, win=doc.defaultView;
    if (el.isContentEditable) {
      el.focus();
      if (el.getRootNode().activeElement!==el) return false;
      const range=doc.createRange();
      range.selectNodeContents(el);
      const selection=win.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      if (!doc.execCommand("insertText", false, value)) return false;
    } else {
      if (el.maxLength >= 0 && value.length > el.maxLength) return false;
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),"value").set.call(el,value);
      el.dispatchEvent(new win.InputEvent("input",{bubbles:true,composed:true,inputType:"insertText",data:value}));
      el.dispatchEvent(new win.Event("change",{bubbles:true,composed:true}));
    }
    return true;
  }
  return {...ok,title:!title || !a.title || set(titleBox,title),body:!description||set(editor,description)};
}
