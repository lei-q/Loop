import { useRef, useState } from "react";
import type { AccountView } from "../api";
import type { BrowserState } from "../browser";
import type { Ctx } from "../LoopApp";
import { band, layoutBindings } from "../appFlow";
import { AppIcon, Avatar, platformSrc } from "../ui/Platform";
import { Icon } from "../ui/icons";
import "./appBindings.css";

type Props = {
  ctx: Ctx;
  web?: BrowserState;
  choices: {id:string; index:number; count:number}[];
  active?: string;
  visible: AccountView[];
  nameOf: (id: string) => string;
  phoneState: (id: string) => string;
  select: (id?: string) => void;
};

const colors = ["blue", "mint", "amber", "violet", "red", "orange"];

function ribbon(from: number, to: number) {
  const a = from - band/2, b = to - band/2;
  return `M0 ${a} C50 ${a} 50 ${b} 100 ${b} v${band} C50 ${b+band} 50 ${a+band} 0 ${a+band} Z`;
}

type TraceField = "platform" | "phoneId" | "id";

export function AppBindings({ctx, web, choices, active, visible, nameOf, phoneState, select}: Props) {
  const [hover, setHover] = useState<{field:TraceField; value:string}>();
  const root = useRef<HTMLElement>(null);
  const choose = (id?:string) => {
    setHover(undefined);
    root.current?.scrollIntoView({block:"start"});
    select(id);
  };
  const { apps, phones, lanes, height } = layoutBindings(visible);
  const independent=web?.bindings.filter(b=>b.standalone&&choices.some(c=>c.id===b.platform)&&(!active||active===b.platform))??[];
  const devices = new Map(ctx.phones.map(p => [p.id, p]));
  const phoneName = (id: string) => devices.get(id)?.name ?? id;
  const palette = new Map(choices.map(({id,index})=>[id, "var(--" + colors[index % colors.length] + ")"]));
  const mark = (id: string) => platformSrc(id) && <span aria-hidden="true"><AppIcon id={id} size={22}/></span>;
  const highlighted = hover ? visible.filter(a => a[hover.field] === hover.value) : [];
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
      d={left ? ribbon(y, appY) : ribbon(appY, phoneY)}
      opacity={!highlighted.length ? .4 : hover && a[hover.field] === hover.value ? .82 : .07}/>)}
  </svg>;
  return <section className="bindings" ref={root} aria-label="账号绑定关系">
    <div className="binding-filters" role="group" aria-label="按 App 筛选">
      <button aria-pressed={!active} onClick={() => choose()}>全部</button>
      {choices.map(({id,count}) => <button key={id} aria-pressed={active === id} title={nameOf(id)}
        onClick={() => choose(id)}>{mark(id)}<span>{nameOf(id)}</span><small>{count}</small></button>)}
    </div>
    {!!independent.length && <div className="web-apps" aria-label="独立浏览器账号">
      {independent.map(b=><button key={b.id} onClick={()=>ctx.go({page:"acct",id:b.id})}>
        {mark(b.platform)}<span><strong>{b.handle}</strong><small>{nameOf(b.platform)} · 仅浏览器</small></span>
      </button>)}
    </div>}
    {!visible.length ? independent.length?null:<p className="dim">{active ? "此 App 暂无绑定账号" : "暂无绑定账号，选择 App 可查看安装状态。"}</p> :
    <div className="card binding-scroll">
      <div className="binding-grid" style={{gridTemplateRows:`auto ${height}px`}}>
        <div>账号 <b>{lanes.length}</b></div><div>App <b>{apps.length}</b></div><div>手机 <b>{phones.length}</b></div>
        <div className="binding-column binding-accounts">
          {lanes.map(({account:a, y}) => <button key={a.id} {...trace("id",a.id)} style={{top:y, borderRightColor:palette.get(a.platform)}}
            title={[a.handle,nameOf(a.platform),phoneName(a.phoneId)].join(" → ")} onClick={() => ctx.go({page:"acct",id:a.id})}>
            <Avatar a={a} size={30} showPlatform={false}/>
            <span><strong>{a.handle}</strong><small>{web?.bindings.some(b=>b.accountId===a.id&&b.valid)?"浏览器 · ":""}{phoneName(a.phoneId)}</small></span>
          </button>)}
        </div>
        {links(true)}
        <div className="binding-column binding-apps">
          {apps.map(({id, members, y, height:h}) => <button key={id} {...trace("platform",id)}
            style={{top:y, height:h, borderColor:palette.get(id)}} aria-pressed={active === id}
            title={nameOf(id)} onClick={() => choose(active === id ? undefined : id)}>
            {mark(id)}<span><strong>{nameOf(id)}</strong>
            <small>{members.length} 个账号 · {new Set(members.map(a=>a.phoneId)).size} 部手机{web?.bindings.some(b=>b.platform===id&&b.valid)?" · 浏览器":""}</small></span>
          </button>)}
        </div>
        {links(false)}
        <div className="binding-column binding-phones">
          {phones.map(({id, count, y, height:h}) => {
            return <button key={id} {...trace("phoneId",id)} style={{top:y, height:h}} title={phoneName(id)}
              disabled={!devices.has(id)} onClick={() => ctx.go({page:"phones",id,accountId:visible.find(a=>a.phoneId===id)?.id})}>
              <Icon name="phone" size={20}/><span><strong>{phoneName(id)}</strong>
              <small>{count} 个账号 · {phoneState(id)}</small></span>
            </button>;
          })}
        </div>
      </div>
    </div>}
  </section>;
}
