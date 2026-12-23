// Only public UI fields. No cookies, private APIs or page-wide text returned.
async (catalog, {platform, op, origin, path, expected, title, body, video, count, keys}) => {
  const a = catalog[platform];
  const visible = el => el && el.getClientRects().length && getComputedStyle(el).visibility !== "hidden";
  const all = (base, selectors) => [...base.querySelectorAll(selectors)].filter(visible);
  const text = el => (el?.innerText || "").trim();
  const clean = s => s.trim().replace(/^@/,"");
  const state = status => ({status, identity:""});
  if (!a || !document.body || document.readyState === "loading") return state("loading");
  if (document.documentURI.startsWith("chrome-error:")) return state("network");
  const weibo=platform==="weibo" && origin==="https://weibo.com" && location.origin==="https://www.weibo.com";
  if (location.origin !== origin && !weibo) {
    if(platform==="weibo"&&location.origin==="https://passport.weibo.com")return state("expired");
    if(platform==="youtube" && location.origin==="https://accounts.google.com" && /signin|ServiceLogin/i.test(location.pathname))return state("expired");
    return state("unknown");
  }
  if (/\/(login|signin|passport|accounts\/login)\b/i.test(location.pathname)
    || all(document,'input[type=password], [class*=login-qrcode], [class*=login-container], [data-testid="loginButton"]').length
    || all(document,'button,a,h1,h2,h3,[role=button]').some(el =>
      /^(扫码登录|验证码登录|立即登录|请先登录|登录|重新登录|Log in|Sign in|Log in to continue)$/i.test(text(el)))) return state("expired");
  if (all(document,'[class*="captcha"],iframe[src*="captcha"],[data-testid="challenge"]').length) return state("unknown");
  const ids = new Set();
  function add(s) {
    const id=clean(s||"");
    if(platform==="weibo"&&!/^\d+$/.test(id))return;
    if (/^[\p{L}\p{N}_.-]{1,60}$/u.test(id) && !/^(login|accounts|settings|profile\.php|home|me|studio|explore)$/i.test(id)) ids.add(id);
  }
  // A visitor can open anybody's /u/ page. Require the owner's edit control.
  if (platform==="weibo" && all(document,'button,a,[role=button]').some(el=>
      /^(编辑个人资料|编辑资料|编辑个人信息)$/.test(text(el))&&!el.closest('article,[role=feed]'))) {
    add(location.pathname.match(a.profile)?.[1]);
  }
  if (a.channelPath && all(document,"ytcp-navigation-drawer,ytcp-account-button").length) add(location.pathname.match(a.profile)?.[1]);
  for (const el of all(document,a.self)) {
    if(el.closest("article,[role=feed],[role=search],[class*=Feed_body]"))continue;
    if (el.matches('a[href]')) {
      const u = new URL(el.href, location.href);
      if(u.origin!==origin && !a.profileHosts?.includes(u.hostname))continue;
      add(platform==="facebook" && u.pathname==="/profile.php" ? u.searchParams.get("id") : u.pathname.match(a.profile)?.[1]);
    } else {
      add(text(el).replace(/^(小红书号|抖音号|快手号|视频号|UID|ID)(?:\s*[:：]\s*|\s+)/i,""));
    }
  }
  // Some creator centres show the ID only in a signed-in header, next to the avatar.
  for (const el of all(document,'header,.account-info,.creator-info,.user-info,[data-testid="account-menu"]')) {
    for (const line of text(el).split("\n")) {
      const m=line.trim().match(/^(?:小红书号|抖音号|快手号|视频号|UID|Account ID|Channel ID)\s*[:：]\s*@?([\p{L}\p{N}_.-]{1,60})$/iu);
      if(m && a.idLabel && line.trim().startsWith(a.idLabel))add(m[1]);
    }
  }
  if (ids.size!==1) return state("unknown");
  const identity=[...ids][0];
  if (expected && clean(expected)!==identity) return state("mismatch");
  const ok={status:"online",identity};
  if (op==="probe") return ok;
  if (!expected) return state("unknown");
  if (op==="metrics") {
    const candidates=new Map();
    const number=/^(?:\d{1,3}(?:[,，]\d{3})+|\d{1,15})(?:\.\d+)?\s*(?:万|亿|[KMBkmb]|%|秒|分钟|s)?$/;
    for(const card of all(document,a.cards)){
      const parts=text(card).split(/\n/).map(v=>v.trim()).filter(Boolean);
      if(parts.length>8) continue;
      let labels=parts.filter(v=>keys.includes(v)), values=parts.filter(v=>number.test(v));
      if(parts.length===1){
        const m=parts[0].match(/^(.+?)\s*[:：]\s*(.+)$/);
        if(m && keys.includes(m[1]) && number.test(m[2])) {labels=[m[1]];values=[m[2]];}
      }
      if(labels.length!==1)continue;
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
  if(path!=="/" && location.pathname!==path && !location.pathname.startsWith(path.replace(/\/$/,"")+"/")) return state("notComposer");
  if (/\/(direct|messages?|inbox|chat|settings|edit-profile|comments?|notifications?)\b/i.test(location.pathname))return state("notComposer");
  const outside = el => el.closest('[role=chat],[role=comment],[data-testid*=reply i],[data-testid*=message i],[class*=private-chat i],[class*=comment-editor i],[class*=profile-edit i]');
  const roots=all(document,a.root).filter(el=>!outside(el)&&(!a.dialog||a.dialog.test(text(el))));
  if(roots.some(el=>!roots.every(other=>other.contains(el)||el.contains(other))))return state("notComposer");
  if (!roots.length) return state("notComposer");
  function fields(selector,hidden=false){
    if(!selector)return [];
    return [...new Set(roots.flatMap(root=>[...root.querySelectorAll(selector)]))]
      .filter(el=>!outside(el)&&!el.disabled&&!el.readOnly&&(hidden||visible(el)));
  }
  const files=fields(a.file,true).filter(el=>el.type==="file"&&!el.files.length&&(count<=1||el.multiple)
      && (video ? /video|\.mp4|\.mov/i : /image|\.png|\.jpg|\.jpeg|\.webp/i).test(el.accept|| (platform==="youtube"?"video":"")));
  const titles=fields(a.title), editors=fields(a.editor);
  const empty=el=>!(el.value||text(el)).trim();
  const cleanDraft=editors.length<=1 && titles.length<=1 && [...editors,...titles].every(empty);
  if(op==="upload")return cleanDraft && files.length===1?files[0]:null;
  if(op==="ready")return {...ok,ready:cleanDraft && (count?files.length===1:editors.length===1)};
  if(!cleanDraft)return {...ok,title:false,body:false,occupied:true};
  if(op!=="fill"||editors.length!==1||titles.length>1)return state("notComposer");
  const editor=editors[0], titleBox=titles[0];
  if(titleBox && !roots.some(root=>root.contains(titleBox)&&root.contains(editor)))return state("notComposer");
  function set(el,value) {
    if (!el || !value || (el.value || text(el)).trim()) return false;
    if (el.isContentEditable) {
      el.focus();
      if (!document.execCommand("insertText", false, value)) return false;
    } else {
      if (el.maxLength >= 0 && value.length > el.maxLength) return false;
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),"value").set.call(el,value);
      el.dispatchEvent(new InputEvent("input",{bubbles:true,inputType:"insertText",data:value}));
      el.dispatchEvent(new Event("change",{bubbles:true}));
    }
    return true;
  }
  const description=!a.title&&title?[title,body].filter(Boolean).join("\n\n"):body;
  return {...ok,title:!title || !a.title || set(titleBox,title),body:!description||set(editor,description)};
}
