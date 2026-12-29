import { useRef, useState, type ReactNode } from "react";
import type { AccountView } from "../api";
import { bindingStatus, sampleMetrics, type Binding, type Site } from "../browser";
import type { Ctx } from "../LoopApp";
import { cardHeight, layoutBindings } from "../appFlow";
import { AppIcon, Avatar, platformSrc } from "../ui/Platform";
import { Icon } from "../ui/icons";
import "./appBindings.css";

type Props = {
  ctx: Ctx;
  browserRows: Binding[];
  sites: Site[];
  choices: {id:string; index:number; count:number}[];
  active?: string;
  visible: AccountView[];
  nameOf: (id: string) => string;
  phoneState: (id: string) => string;
  select: (id?: string) => void;
  children?: ReactNode;
};

const colors = ["blue", "mint", "amber", "violet", "red", "orange"];

function ribbon(from: number, to: number, band: number) {
  const a = from - band/2, b = to - band/2;
  return `M0 ${a} C50 ${a} 50 ${b} 100 ${b} v${band} C50 ${b+band} 50 ${a+band} 0 ${a+band} Z`;
}

type TraceField = "platform" | "phoneId" | "id";

export function AppBindings({ctx, browserRows, sites, choices, active, visible, nameOf, phoneState, select, children}: Props) {
  const [hover, setHover] = useState<{field:TraceField; value:string}>();
  const root = useRef<HTMLElement>(null);
  const choose = (id?:string) => {
    setHover(undefined);
    root.current?.scrollIntoView({block:"start"});
    select(id);
  };
  // One lane per login environment. Only an explicit accountId link reduces
  // the account count. Display names can be identical for independent users.
  const rows = [
    ...visible.map(a=>({id:a.id,platform:a.platform,phoneId:a.phoneId,phone:a,browser:undefined})),
    ...browserRows.map(b=>({id:b.id,platform:b.platform,phoneId:(sites.find(s=>s.id===b.platform)?.global?"web:global":"web:cn")+":"+(b.profile??0),phone:undefined,browser:b})),
  ];
  const { apps, phones, lanes, height, band } = layoutBindings(rows);
  const unique = (members:typeof rows)=>new Set(members.map(a=>a.browser?.accountId??a.id)).size;
  const devices = new Map(ctx.phones.map(p => [p.id, p]));
  const phoneName = (id: string) => devices.get(id)?.name ?? id;
  const palette = new Map(choices.map(({id,index})=>[id, "var(--" + colors[index % colors.length] + ")"]));
  const mark = (id: string) => <span aria-hidden="true">
    {platformSrc(id) ? <AppIcon id={id} size={22}/> : <Icon name="apps" size={22}/>}
  </span>;
  const highlighted = hover ? rows.filter(a => a[hover.field] === hover.value) : [];
  const trace = (field:TraceField, value:string) => {
    const show = () => setHover({field, value});
    const hide = () => setHover(undefined);
    return {
      onMouseEnter:show, onMouseLeave:hide, onFocus:show, onBlur:hide,
      "data-muted": !!highlighted.length && !highlighted.some(a => a[field] === value),
    };
  };
  const links = (left: boolean) => <svg className="binding-links" aria-hidden="true" viewBox={`0 0 100 ${height}`} preserveAspectRatio="none">
    {lanes.map(({account:a, y, appY, phoneY}) => <path key={a.id} fill={palette.get(a.platform)}
      d={left ? ribbon(y, appY, band) : ribbon(appY, phoneY, band)}
      opacity={!highlighted.length ? .4 : hover && a[hover.field] === hover.value ? .82 : .07}/>)}
  </svg>;
  return <section className={choices.length >= 7 ? "bindings many-apps" : "bindings"} ref={root} aria-label="账号绑定关系">
    <div className="binding-filters" role="group" aria-label="按 App 筛选">
      <button aria-pressed={!active} onClick={() => choose()}>全部</button>
      {choices.map(({id,count}) => <button key={id} aria-pressed={active === id} title={nameOf(id)}
        onClick={() => choose(id)}>{mark(id)}<span>{nameOf(id)}</span><small>{count}</small></button>)}
    </div>
    <div className="binding-content">
    {!rows.length ? <p className="dim">{active ? "此 App 暂无绑定账号" : "暂无绑定账号，选择 App 可查看安装状态。"}</p> :
    <div className="binding-scroll">
      <div className="binding-grid" style={{gridTemplateRows:`auto ${height}px`}}>
        <div>账号 <b>{unique(rows)}</b></div><div>App <b>{apps.length}</b></div><div>登录环境 <b>{phones.length}</b></div>
        <div className="binding-column binding-accounts">
          {lanes.map(({account:a, y}) => {
            const b=a.browser;
            const handle=b?(b.standalone?b.handle:b.identity):a.phone.handle;
            const linked=browserRows.find(x=>!x.standalone&&x.accountId===a.id);
            const [metric]=sampleMetrics(b?.samples[0]);
            const detail=b?b.standalone?"独立浏览器 · "+(metric?metric.join(" "):b.identity):"浏览器 · 关联 "+b.handle
              :"手机 · "+phoneName(a.phoneId)+(linked?" · 已关联":"");
            return <button key={a.id} {...trace("id",a.id)} data-source={b?"browser":"phone"} style={{top:y, height:cardHeight}}
              title={[nameOf(a.platform),handle,detail,b&&bindingStatus(b)].filter(Boolean).join(" · ")}
              onClick={()=>b&&!b.standalone?ctx.go({page:"phones",tab:"browser",accountId:b.accountId,focus:b.platform}):ctx.go({page:"acct",id:a.id})}>
              {a.phone?<Avatar a={a.phone} size={30} showPlatform={false}/>:<span className="binding-web"><Icon name="devices" size={18}/></span>}
              <span><strong>{handle}</strong><small>{detail}</small></span>
            </button>;
          })}
        </div>
        {links(true)}
        <div className="binding-column binding-apps">
          {apps.map(({id, members, y, height:h}) => <button key={id} {...trace("platform",id)}
            style={{top:y, height:h, backgroundColor:`color-mix(in srgb, ${palette.get(id)} ${active === id ? 24 : 14}%, var(--panel))`}} aria-pressed={active === id}
            title={nameOf(id)} onClick={() => choose(active === id ? undefined : id)}>
            {mark(id)}<span><strong>{nameOf(id)}</strong>
            <small>{unique(members)} 个账号 · {members.length} 条绑定</small></span>
          </button>)}
        </div>
        {links(false)}
        <div className="binding-column binding-phones">
          {phones.map(({id, count, y, height:h}) => {
            const web=rows.find(a=>a.phoneId===id)?.browser;
            const label = web ? `${id.startsWith("web:global")?"海外":"国内"}浏览器 ${(web.profile??0)+1}` : phoneName(id);
            const detail = `${count} 个账号 · ${web ? (count===1 ? bindingStatus(web) : "管理登录") : phoneState(id)}`;
            const title = `${label} · ${detail}`;
            if(web)return <button key={id} {...trace("phoneId",id)} style={{top:y,height:h}} title={title}
              onClick={()=>ctx.go({page:"phones",tab:"browser",accountId:count===1?web.accountId:undefined,focus:count===1?web.platform:undefined})}>
              <Icon name="devices" size={20}/><span><strong>{label}</strong><small>{detail}</small></span>
            </button>;
            return <button key={id} {...trace("phoneId",id)} style={{top:y, height:h}} title={title}
              disabled={!devices.has(id)} onClick={() => ctx.go({page:"phones",id,accountId:visible.find(a=>a.phoneId===id)?.id})}>
              <Icon name="phone" size={20}/><span><strong>{label}</strong><small>{detail}</small></span>
            </button>;
          })}
        </div>
      </div>
    </div>}
    {children}
    </div>
  </section>;
}
