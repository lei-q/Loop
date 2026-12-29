import { useEffect, useRef, useState } from "react";
import { Icon } from "../../ui/icons";
import { SectionHead, Toggle } from "../../ui/kit";
import { choose, cues, durations, ids, preferences, readingVolume, scenes, type Cue, type Preferences, type Scene } from "../../sounds/catalog";
import peaks from "../../sounds/peaks.json";
import { current, play, savePreferences, stopAudio, watchPreview } from "../../sounds/player";
import "./sounds.css";

const groups = [...new Set(ids.map(id => scenes[id][0]))];
const examples: {label:string; events:Scene[]; scale?:number}[] = [
  {label:"正在看对话", events:["reply"], scale:readingVolume},
  {label:"切到后台", events:["reply"]},
  {label:"20 台同时完成", events:Array(20).fill("done")},
  {label:"任务完成并回复", events:["done","reply"]},
  {label:"接管、失败与完成同时发生", events:["takeover","failure","done"]},
];

// 32 peak amplitudes per clip, normalized to each clip's own maximum.
function Wave({ cue }: {cue:Cue}) {
  return <svg className="sound-wave" viewBox="0 0 96 28" aria-hidden="true">
    <path stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"
      d={peaks[cue].map((v,i)=>"M"+(3*i+1.5)+" "+(14-v)+"v"+(2*v+.2)).join(" ")}/>
  </svg>;
}

export function Sounds() {
  const [prefs, set] = useState(current);
  const [undo, setUndo] = useState<Preferences>();
  const [warning, warn] = useState(false);
  const [error, setError] = useState(false);
  const [example, explain] = useState("");
  const [active, mark] = useState<{cue: Cue; label: string}>();
  const request = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const previewing = useRef(false);
  function stop() {
    request.current++;
    clearTimeout(timer.current);
    if (previewing.current) stopAudio();
    previewing.current = false;
    mark(undefined);
  }
  useEffect(() => {
    watchPreview(stop);
    return () => { watchPreview(); stop(); };
  }, []);

  function save(next: Preferences, restore?: Preferences) {
    if (prefs.sounds !== next.sounds || !next.enabled || !next.volume) stop();
    warn(!savePreferences(next));
    set(next);
    setUndo(restore);
    setError(false);
    explain("");
  }
  function update(id: Scene, patch: Partial<Preferences["sounds"][Scene]>) {
    save({...prefs, sounds: {...prefs.sounds, [id]: {...prefs.sounds[id], ...patch}}});
  }
  function preview(list: Cue[], id?: Scene, scale = 1) {
    stop();
    explain("");
    if (!prefs.volume) return;
    const ticket = request.current;
    previewing.current = true;
    setError(false);
    async function next(i: number) {
      const cue = list[i];
      const label = id ? scenes[id][1] : (i+1) + " / " + list.length;
      mark({cue, label});
      const ok = await play(cue, scale, true);
      if (request.current !== ticket) return;
      if (!ok) { stop(); setError(true); return; }
      timer.current = setTimeout(() => {
        if (i + 1 < list.length) void next(i + 1);
        else stop();
      }, durations[cue] + (i + 1 < list.length ? 520 : 0));
    }
    void next(0);
  }

  function simulate(index: number) {
    const {label, events, scale} = examples[index];
    const winner = choose(events.map((scene,i)=>({scene,id:String(i)})), prefs);
    if (winner) preview([prefs.sounds[winner.scene].cue], winner.scene, scale);
    else { stop(); setError(false); }
    explain(label + " · " + (winner ? scenes[winner.scene][1] + " · " + prefs.sounds[winner.scene].cue +
      (scale ? "（音量 40%）" : "（正常音量）") : "当前设置下静音"));
  }

  const all = [...new Set(ids.map(id => prefs.sounds[id].cue))];
  const count = ids.filter(id => prefs.sounds[id].enabled).length;
  const sub = !prefs.volume ? "音量为零，调高音量后可试听。" : !prefs.enabled ? "提醒已静音，仍可手动试听。" :
    "已开启 " + count + " / " + ids.length + " 个场景。设置自动保存在本机。";
  return <div className="sound-settings">
    <SectionHead title="提示音" sub={sub}>
      {undo && <button className="plain" onClick={() => save(undo)}>撤销恢复</button>}
      <button className="plain" onClick={() => save(preferences(), undo ?? prefs)}>恢复推荐</button>
      <Toggle label="开启提示音" on={prefs.enabled} onChange={enabled => save({...prefs, enabled})} />
    </SectionHead>
    <div className="sound-master card set-card">
      <div className="sound-controls">
        <label><Icon name={prefs.enabled && prefs.volume ? "soundOn" : "sound"} size={18}/>音量
          <input type="range" min="0" max="100" value={prefs.volume} aria-label="提示音音量"
            onChange={e => save({...prefs, volume:Number(e.target.value)})}/>
          <output>{prefs.volume}%</output>
        </label>
        <select aria-label="模拟提醒" value="" onChange={e=>simulate(Number(e.target.value))}>
          <option value="" disabled>模拟提醒</option>
          {examples.map(({label},i)=><option key={label} value={i}>{label}</option>)}
        </select>
        <button className="btn" disabled={!prefs.volume} onClick={() => active ? stop() : preview(all)}>
          <Icon name={active ? "stop" : "play"} size={15}/>{active ? "停止试听" : "连播 " + all.length + " 种声音"}
        </button>
      </div>
      <div role="status" className="sound-info">
        {error ? "播放失败，请检查音频输出后重试。" : example || (active ? "正在试听 · " + active.label + " · " + active.cue :
          "查看当前对话时，回复音量降至 40%。同时发生的提醒只播放优先级最高的一条。")}
      </div>
      {warning && <div role="alert">本机存储不可用，更改仅在本次运行中生效。</div>}
    </div>
    <div className="sound-groups">
      {groups.map(group => {
        const groupIds = ids.filter(id => scenes[id][0] === group);
        return <section key={group} aria-label={group}>
          <h3>{group}<small>{groupIds.filter(id=>prefs.sounds[id].enabled).length} / {groupIds.length} 开启</small></h3>
          <div className="card">{groupIds.map(id => {
            const label = scenes[id][1], {enabled, cue} = prefs.sounds[id];
            return <div className="sound-row" key={id} data-enabled={enabled} data-playing={active?.cue === cue}>
              <button className="sound-play" disabled={!prefs.volume} aria-label={"试听" + label} title={"试听 " + cue + " · " + durations[cue] + " ms"} onClick={()=>preview([cue], id)}>
                <Icon name="play" size={17}/><span>{label}</span><Wave cue={cue}/>
              </button>
              <small>{durations[cue]} ms</small>
              <select value={cue} aria-label={label + "的提示音"} onChange={e=>{
                const cue = e.target.value as Cue;
                update(id, {cue});
                preview([cue], id);
              }}>{cues.map(c => <option key={c} value={c}>{c}</option>)}</select>
              <Toggle label={label} on={enabled} onChange={enabled => update(id, {enabled})}/>
            </div>;
          })}</div>
        </section>;
      })}
    </div>
  </div>;
}
