import { useEffect, useState } from "react";
import { type CharterBody, type CharterList, loop } from "../../api";
import { Tag, Toggle } from "../../ui/kit";
import { AppIcon } from "../../ui/Platform";
import type { Ctx } from "../../LoopApp";

type Kind = "all" | "account" | "app";
const WHERE: { id: Kind; label: string }[] = [
  { id: "all", label: "所有账号、所有 App" },
  { id: "app", label: "某个 App" },
  { id: "account", label: "某个账号（只能禁词）" },
];
/** The apps a user is likely to mean, by package: a rule for an app is matched on the package. */
const APPS = [
  { id: "xhs", value: "com.xingin.xhs", label: "小红书" },
  { id: "douyin", value: "com.ss.android.ugc.aweme", label: "抖音" },
];

/**
 * 我的公约: rules the user writes for Loop that the code holds it to (a button a task never taps, words a reply or a caption never
 * carries). Written here by hand, never by the model: a rule that stops tasks must not come from a guess. What cannot be checked by
 * a machine (tone) stays an ordinary rule on the account.
 */
export function Charters({ ctx }: { ctx: Ctx }) {
  const [data, setData] = useState<CharterList | null>(null);
  const [where, setWhere] = useState<Kind>("all");
  const [app, setApp] = useState(APPS[0].value);
  const [account, setAccount] = useState("");
  const [buttons, setButtons] = useState<string[]>([]);
  const [words, setWords] = useState("");
  const [busy, setBusy] = useState(false);
  const load = () => loop.charters().then((d) => { setData(d); setAccount((a) => a || d.accounts[0]?.id || ""); }).catch((e) => ctx.toast(String(e), true));
  useEffect(() => { load(); }, []);

  const wordsList = words.split(/[\n,，、；;]+/).map((w) => w.trim()).filter(Boolean);
  const body = (): CharterBody => ({
    scope: where === "all" ? { kind: "all" } : where === "app" ? { kind: "app", value: app.trim() } : { kind: "account", value: account },
    denyButtons: where === "account" ? [] : buttons,
    denyWords: wordsList,
  });
  const save = async () => {
    setBusy(true);
    try {
      await loop.charterAdd(body());
      setButtons([]); setWords("");
      ctx.toast("公约记下了，马上生效");
      await load();
    } catch (e) { ctx.toast(String(e), true); }
    setBusy(false);
  };
  const flip = async (id: string, on: boolean) => {
    try { await loop.charterSet(id, on); ctx.toast(on ? "已重新启用" : "已停用，不再拦"); } catch (e) { ctx.toast(String(e), true); }
    load();
  };

  return (
    <div className="card set-card">
      <h4 className="h4">我的公约</h4>
      <div className="bd-sum">你自己立的、Loop 必须照办的规矩：它不只是写给模型看的，代码会真的拦。只能在这里写，Loop 自己不能加。语气、风格这类机器判不了的，写在账号的规矩里就好。</div>

      {data && data.list.length === 0 && <div className="dim" style={{ marginTop: 10 }}>还没有公约。</div>}
      {data?.list.map((c) => (
        <div key={c.id} className={`row2 bd-row ${c.on ? "" : "off"}`}>
          <span style={{ flex: 1 }}>{c.text}</span>
          {c.hits > 0 && <Tag title="拦下或改交给你看的次数">拦过 {c.hits} 次</Tag>}
          <Toggle on={c.on} label={c.on ? "停用这条公约" : "启用这条公约"} onChange={(v) => flip(c.id, v)} />
        </div>
      ))}

      <div className="bd-form">
        <label className="bd-l">范围
          <select value={where} onChange={(e) => setWhere(e.target.value as Kind)}>
            {WHERE.map((w) => <option key={w.id} value={w.id}>{w.label}</option>)}
          </select>
        </label>
        {where === "app" && (
          <label className="bd-l">哪个 App
            <div className="app-marks" role="group" aria-label="选择 App">
              {APPS.map((a) => <button key={a.value} type="button" className={app === a.value ? "selected" : ""}
                aria-pressed={app === a.value} onClick={() => setApp(a.value)}>
                <AppIcon id={a.id} size={22}/>{a.label}
              </button>)}
            </div>
          </label>
        )}
        {where === "account" && (
          <label className="bd-l">哪个账号
            <select value={account} onChange={(e) => setAccount(e.target.value)}>
              {data?.accounts.map((a) => <option key={a.id} value={a.id}>{a.handle}</option>)}
            </select>
          </label>
        )}
        {where !== "account" && (
          <div className="bd-l">手机任务不能点的按钮（点了会被拦下，任务里写了「允许」也不行）
            <div className="bd-items">
              {data?.choices.buttons.map((b) => (
                <button key={b} type="button" className={`chip ${buttons.includes(b) ? "on" : ""}`} onClick={() => setButtons((s) => (s.includes(b) ? s.filter((x) => x !== b) : [...s, b]))}>{b}</button>
              ))}
            </div>
          </div>
        )}
        <label className="bd-l">回复和文案里不能出现的词（换行或逗号隔开，每个至少两个字）
          <textarea rows={2} value={words} onChange={(e) => setWords(e.target.value)} placeholder="例如：最低价、全网最" />
        </label>
        <div>
          <button className="btn" disabled={busy || (!buttons.length && !wordsList.length) || (where === "account" && !account)} onClick={save}>记下这条公约</button>
        </div>
      </div>
      <div className="src">写入的公约在 loop-core/src/charter.rs 里检查；被拦时 Loop 会告诉任务是哪一条公约挡住的。</div>
    </div>
  );
}
