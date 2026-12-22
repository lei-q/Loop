import type {Person} from "./data";
export function Avatar({p,size=34,tie=false}:{p:Person;size?:number;tie?:boolean}){
 return <span className="av" style={{width:size,height:size,fontSize:Math.round(size*.4),background:"linear-gradient(135deg,"+p.col.join(",")+")"}}>{p.avatarStyle?<span className="default-avatar" aria-hidden="true" style={p.avatarStyle}/>:Array.from(p.name)[0]}{tie&&p.tie&&<span className="tie">{p.tie}</span>}</span>
}
export function Tag({tag}:{tag:string[]}){return <span className={"st "+tag[0]}>{tag[1]}</span>}
export function Evidence({value,show}:{value:[string,string[]];show:(ids:string[])=>void}){
 return value[1].length?<button className="ev" onClick={()=>show(value[1])}>{value[0]}</button>:<>{value[0]}</>
}
export type Sent=Record<string,{x:string;t:string;edited:boolean;prom?:string}>;
export function trend(d:number|null){return d==null?["bl","新的"]:d<=-10?["am","在变冷"]:d>=8?["mi","在升温"]:["gr","平稳"]}
