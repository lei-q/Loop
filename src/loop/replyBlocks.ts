export type Post = { title:string; body:string };
type ReplyBlock = {kind:"text"; text:string} | ({kind:"post"} & Post);

// Draft markers in Markdown examples are literal, including while a fence is still open.
function outsideFences(lines: string[], visit: (line: string, index: number) => void) {
  let fence = "";
  lines.forEach((line, i) => {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = "";
    } else if (marker && !(marker[1][0] === "`" && marker[2].includes("`"))) {
      fence = marker[1];
    } else visit(line, i);
  });
}

// Only a closed, explicitly marked draft can be handed off. Keep surrounding
// advice and other drafts out of the payload, including during streaming.
export function replyBlocks(text:string): ReplyBlock[] {
  if (!text.includes(":::post")) return [{kind:"text",text}];
  const lines = text.replace(/\r\n/g,"\n").split("\n");
  const blocks: ReplyBlock[] = [];
  let start=0, post=-1;
  const prose=(end:number)=>{
    const text=lines.slice(start,end).join("\n").trim();
    if(text) blocks.push({kind:"text",text});
  };
  outsideFences(lines, (line,i)=>{
    if(line.trim()===":::post") {
      post=i;
    } else if(post>=0 && line.trim()===":::") {
      const title=lines[post+1]?.match(/^标题[：:](.*)$/);
      const content=lines.slice(post+2,i).join("\n").trim();
      const body=content.replace(/^正文[：:]/,"").trim();
      if(title && /^正文[：:]/.test(content) && body) {
        prose(post);
        blocks.push({kind:"post",title:title[1].trim(),body});
        start=i+1;
      }
      post=-1;
    }
  });
  prose(lines.length);
  return blocks;
}

export function readableReply(text:string) {
  return replyBlocks(text).map(b=>b.kind==="text" ? b.text : [b.title && "# "+b.title,b.body].filter(Boolean).join("\n\n")).join("\n\n");
}

// Don't flatten formatted replies into a text-only summary or split a Markdown block
// with the automatic paragraph breaks used for unformatted action descriptions.
export function formattedReply(text: string) {
  return /^(?: {4}|\t| {0,3}(?:[#>+*-]|\d+[.)]\s|~~~|===))|[`|*_~<\[]|https?:\/\//im.test(text);
}

export function replyBody(text: string, streaming = false) {
  if (streaming && text.includes(":::")) {
    const lines = text.split("\n");
    outsideFences(lines, (line, i) => {
      if (/^:::(?:post)?\s*$/.test(line)) lines[i] = "";
    });
    text = lines.join("\n");
  }
  return formattedReply(text) ? text : actionLines(text);
}

// Display-only breaks. Leave Markdown, source material and the original task payload intact.
export function actionLines(text:string) {
  if (/^\s*(?:[#>*+|-]|\d+[.)]\s)|\x60|https?:\/\/|\[.*\]\(|\*\*|:::post/m.test(text)) return text;
  return text.split("\n").map(line=>{
    if (line.length<44) return line;
    const steps=line.split(/(?<=[，。；！？])(?=\s*(?:首先|先(?:去|打开|检查|核对)|然后|之后|接着|随后|再(?:去|进|打|检查|读取|确认|核对|搜索|整理|把|将|看)|最后|第[一二三四五六七八九十\d]+步|完成后|如果|如需|遇到|注意|不会|不做|禁止))/u);
    if(steps.length>1)return steps.join("\n\n");
    return line.length>=85?line.replace(/([。！？；])(?=[^」』”’）)\s])/gu,"$1\n\n"):line;
  }).join("\n");
}
