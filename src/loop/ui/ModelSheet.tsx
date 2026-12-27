import { useEffect, useMemo, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { CapView, JsonMode, loop, ModelInfo, PhoneEngineSettingsView, Price, Protocol, SettingsView } from "../api";
import { Sheet } from "./Sheet";
import { Dropdown, DropItem } from "./Dropdown";
import { Icon } from "./icons";

const CUSTOM = "__custom";
const ZERO: Price = { input: 0, cachedInput: 0, output: 0 };
const JSON_HINT: Record<JsonMode, string> = {
  object: "object（默认）：要求返回 JSON 对象，大多数接口都支持",
  schema: "schema：按 json_schema 约束，支持的接口上更稳",
  none: "none：接口不支持 response_format 时用，只靠提示词要求格式",
};

/** A provider id for a new custom provider: its name if ASCII, else custom-xxxx. */
function slug(name: string, taken: Record<string, unknown>) {
  let s = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30);
  if (!s || taken[s]) s = `custom-${Math.random().toString(36).slice(2, 6)}`;
  return s;
}

/**
 * 编辑一项能力用的模型: Provider（内置的官方接口或自定义）、Protocol、API Key、Model、Price、Json.
 * Built-in providers can list their models (Loop 官方 with protocol and price per model);
 * picking one fills protocol and price. Anything unreachable is typed in by hand.
 */
export function ModelSheet({ cap, st, engine, onSaved, onClose, toast }: {
  cap: CapView; st: SettingsView; engine: PhoneEngineSettingsView | null;
  onSaved: (v: SettingsView) => void; onClose: () => void; toast: (m: string, bad?: boolean) => void;
}) {
  const phone = cap.id === "phone";
  const sma = cap.id.startsWith("sma_");
  const fromFile = engine?.enabled && engine.source === "file";
  const r = cap.route;
  const customs = Object.entries(st.providers).filter(([id, p]) => !p.builtin && !st.catalog.some((b) => b.id === id));
  const [pid, setPid] = useState(r?.provider ?? "loop");
  const [newName, setNewName] = useState("");
  const saved = st.providers[pid];
  const builtin = st.catalog.find((b) => b.id === pid);
  const [baseUrl, setBaseUrl] = useState(saved?.baseUrl || builtin?.baseUrl || "");
  const [protocol, setProtocol] = useState<Protocol>(r?.protocol ?? builtin?.protocol ?? "openai");
  const [key, setKey] = useState("");
  const [model, setModel] = useState(r?.model ?? "");
  const [price, setPrice] = useState<Price>(r?.price ?? ZERO);
  const [json, setJson] = useState<JsonMode>(r?.json ?? "object");
  const [list, setList] = useState<ModelInfo[] | null>(null);
  const [listErr, setListErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState("");
  const [priceNote, setPriceNote] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [shareUiTree, setShareUiTree] = useState(false);
  const [screenshots, setScreenshots] = useState(false);
  // 同意只针对这一次选择的接收方和模型，不能从历史设置带入。
  useEffect(() => {
    setShareUiTree(false);
    setScreenshots(false);
  }, [pid, newName, baseUrl, protocol, key, model]);
  const phoneReady = !!engine && !!baseUrl.trim() && !!model.trim() && (pid !== CUSTOM || !!newName.trim());
  const local = pid === "loop_local_llamacpp";
  const canSave = !saving && !!model.trim() && (!phone || (phoneReady && shareUiTree && (local || !!saved?.keySet || !!key.trim())));

  const isCustom = pid === CUSTOM || (!builtin && pid !== CUSTOM);
  const providerItems: DropItem[] = [
    ...st.catalog.map((b) => ({ value: b.id, label: b.name, tag: st.providers[b.id]?.keySet ? "已填密钥" : undefined, note: b.note || undefined, group: b.id === "loop_local_llamacpp" ? "本地推理" : "官方接口" })),
    ...customs.map(([id, p]) => ({ value: id, label: p.name || id, tag: p.keySet ? "已填密钥" : undefined, note: p.baseUrl || undefined, group: "你加的" })),
    { value: CUSTOM, label: "自定义", note: "任意 OpenAI / Anthropic 兼容接口", group: "其他" },
  ];
  const keyHint = pid !== CUSTOM && st.providers[pid]?.keySet ? st.providers[pid].keyHint : "";

  const changeProvider = (id: string) => {
    setPid(id);
    setList(null);
    setListErr(null);
    setFilter("");
    setKey("");
    const b = st.catalog.find((x) => x.id === id);
    const p = st.providers[id];
    setBaseUrl(p?.baseUrl || b?.baseUrl || "");
    if (b) { setProtocol(b.protocol); setJson(b.json); }
    // Keep the model only if it was this provider's.
    if (id !== r?.provider) { setModel(""); setPrice(ZERO); setPriceNote(null); }
    else if (r) { setModel(r.model); setPrice(r.price); setProtocol(r.protocol); setJson(r.json); }
  };

  const fetchList = async (id = pid) => {
    setLoading(true);
    setListErr(null);
    try {
      const l = await loop.listModels(id, baseUrl, protocol, key.trim() || null);
      setList(l);
    } catch (e) {
      setList(null);
      setListErr(String(e));
    } finally {
      setLoading(false);
    }
  };
  // Loop 官方 publishes its list (with prices) without a key; others once a key is there.
  useEffect(() => {
    if (pid === CUSTOM) return;
    const b = st.catalog.find((x) => x.id === pid);
    if (local || (b && b.modelsUrl) || st.providers[pid]?.keySet) fetchList(pid);
  }, [pid]);

  const choose = (m: ModelInfo) => {
    setModel(m.id);
    if (m.protocol) setProtocol(m.protocol);
    if (m.price) {
      setPrice(m.price);
      setPriceNote(m.priceFrom === "list" ? (pid === "loop" ? "价格来自 Loop 官方的模型目录，已按平台折扣算好（元 / 百万 tokens），和实际扣的积分一致" : `价格来自 ${builtin?.name ?? "接口"} 的模型列表，已换算成元`) : "参考价，按你的账单改");
    } else {
      setPriceNote("这个模型没有现成价格，请按官网价格填（元 / 百万 tokens）");
    }
  };

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return (list ?? []).filter((m) => !f || m.id.toLowerCase().includes(f));
  }, [list, filter]);

  const save = async () => {
    const id = pid === CUSTOM ? slug(newName, st.providers) : pid;
    const name = pid === CUSTOM ? newName.trim() || id : saved?.name || builtin?.name || id;
    if (pid === CUSTOM && !newName.trim()) { toast("给自定义的服务商起个名字", true); return; }
    if (!canSave || (isCustom && !baseUrl.trim())) return;
    const route = { provider: id, model: model.trim(), protocol, json, price };
    const provider = { id, name, baseUrl: baseUrl.trim(), apiKey: key.trim() || null, builtin: builtin?.id ?? "" };
    setSaving(true);
    try {
      const v = cap.id === "phone"
        ? await loop.savePhoneModel(route, provider, shareUiTree, screenshots)
        : await loop.saveModel(cap.id, route, provider);
      onSaved(v);
      toast(phone ? "已保存并启用新手机引擎，下一次任务生效" : `已保存 · ${cap.label}用 ${name} · ${model.trim()}，下一次调用就生效`);
      onClose();
    } catch (e) {
      toast(String(e), true);
    } finally {
      setSaving(false);
    }
  };

  const num = (k: keyof Price) => (
    <label>{k === "input" ? "输入" : k === "cachedInput" ? "缓存输入" : "输出"}
      <input type="number" min={0} step="0.01" value={price[k]} onChange={(e) => { setPrice({ ...price, [k]: Number(e.target.value) || 0 }); setPriceNote(null); }} />
    </label>
  );

  return (
    <Sheet icon="◇" title={`${cap.label} 用哪个模型`} sub={cap.hint} width={760} onClose={onClose}
      foot={<>
        <span className="sp" />
        <button className="btn gh" onClick={onClose}>取消</button>
        <button className="btn pri" disabled={!canSave || (isCustom && !baseUrl.trim())} onClick={save}>{saving ? "保存中…" : phone ? "保存并启用新引擎" : "保存"}</button>
      </>}>
      <div className="form msheet">
        <div className="mfield">
          <span className="mlbl">服务商</span>
          <Dropdown value={pid} onChange={changeProvider} items={providerItems} />
          {builtin?.note && <span className="hint">{builtin.note}</span>}
        </div>
        {pid === CUSTOM && (
          <label>名称<input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="比如：我的中转" /></label>
        )}
        {/* Official providers use their known address; only custom ones need one. */}
        {isCustom && (
          <label>接口地址
            <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.example.com/v1" />
          </label>
        )}
        <div className="mrow">
          <label>接口协议
            <div className="seg">
              {(["openai", "anthropic"] as Protocol[]).map((p) => <button key={p} disabled={(local || sma) && p !== "openai"} className={protocol === p ? "on" : ""} onClick={() => setProtocol(p)}>{p}</button>)}
            </div>
          </label>
          <label>JSON 输出
            <div className="seg">
              {(["object", "schema", "none"] as JsonMode[]).map((j) => <button key={j} className={json === j ? "on" : ""} onClick={() => setJson(j)}>{j}</button>)}
            </div>
          </label>
        </div>
        <span className="hint" style={{ marginTop: -6 }}>{JSON_HINT[json]}</span>
        {pid !== CUSTOM && st.providers[pid]?.managedBy ? (
          <label>API 密钥
            <div className="managed-key"><Icon name="check" size={14}/> 由 Loop 账号 {st.providers[pid].managedBy} 自动提供 · 用量从账号积分里扣<span className="mono dim">{keyHint}</span></div>
            <span className="hint">余额、积分不足提醒和账单都按当前账号计算。要手动更换密钥，先在「设置 → 账单与用量」退出登录。</span>
          </label>
        ) : (
          <label>API 密钥
            <div className="row2">
              <input type="password" style={{ flex: 1 }} value={key} onChange={(e) => setKey(e.target.value)} placeholder={keyHint ? `已填 ${keyHint}，不改就留空` : "sk-…"} autoComplete="off" />
              {builtin?.keyUrl && <button className="btn sm gh" onClick={() => openUrl(builtin.keyUrl)}>去获取密钥</button>}
            </div>
            <span className="hint">{pid === "loop" ? "在「设置 → 账单与用量」登录 Loop 账号后，密钥自动接上，按积分扣费" : "同一个服务商的密钥各项能力共用，填一次就行"}</span>
          </label>
        )}
        <label>模型
          <div className="row2">
            <input style={{ flex: 1 }} value={model} onChange={(e) => { setModel(e.target.value); setPriceNote(null); }}
              onBlur={() => { const m = list?.find((x) => x.id === model.trim()); if (m && m.id !== r?.model) choose(m); }}
              placeholder={cap.vision ? "要能看图的模型，比如 qwen-vl-max" : "模型名"} />
            <button className="btn sm" disabled={loading || (pid === CUSTOM && !baseUrl.trim())} onClick={() => fetchList()}>{loading ? "查询中…" : list ? "刷新列表" : "查看模型列表"}</button>
          </div>
          {listErr && <span className="hint down">{listErr}</span>}
        </label>
        {list && (
          <div className="mlist">
            <input placeholder={`在 ${list.length} 个模型里搜…`} value={filter} onChange={(e) => setFilter(e.target.value)} />
            <div className="ml">
              {shown.map((m) => (
                <div key={m.id} className={`mi ${m.id === model ? "on" : ""}`} onClick={() => choose(m)}>
                  <span className="mono">{m.id}</span>
                  {m.protocol && <span className="tag">{m.protocol}</span>}
                  <span className="dim mono">{m.price ? `¥${m.price.input} / ¥${m.price.output}` : "—"}</span>
                </div>
              ))}
              {shown.length === 0 && <div className="dim" style={{ padding: 8 }}>没有匹配的模型，可以直接在上面手动填</div>}
            </div>
          </div>
        )}
        <div>
          <div className="lbl">价格 <span className="dim">（元 / 百万 tokens，用来记账和算预算）</span></div>
          <div className="mrow3">{num("input")}{num("cachedInput")}{num("output")}</div>
          {priceNote && <span className="hint">{priceNote}</span>}
        </div>
        {phone && <div className="phone-sharing">
          <div>接收方：<bdi>{newName && pid === CUSTOM ? newName : saved?.name || builtin?.name || "自定义服务商"}</bdi> · <bdi className="mono">{baseUrl.trim() || "请填写接口地址"}</bdi></div>
          {fromFile && <div>当前 JSON 优先。保存后改用此模型，保留文件路径。</div>}
          <label className="phone-consent">
            <input type="checkbox" id="phone-engine-consent" disabled={saving || !phoneReady} checked={shareUiTree} onChange={(e) => setShareUiTree(e.target.checked)} />
            允许向该服务商发送任务、界面文字（含输入框内容）和整理结果。
          </label>
          <label className="phone-consent">
            <input type="checkbox" id="phone-engine-screenshots" disabled={saving || !phoneReady} checked={screenshots} onChange={(e) => setScreenshots(e.target.checked)} />
            也允许发送手机截图（可选，模型需支持看图）。
          </label>
          <div className="dim">{st.locateOverride ? "脚本找按钮时使用单独设置的看屏幕模型，不受此截图选项控制。" : "脚本找按钮时跟随手机模型，只有勾选后才可发送截图。"}</div>
          <div className="dim">本次选择适用于这台电脑接下来的手机任务，包括配对端发起的任务，不替换正在执行的任务。任务轨迹保存在本机。</div>
          {!local && !saved?.keySet && !key.trim() && <div className="down">请先填写 API 密钥或选择已配置的服务商。</div>}
        </div>}
        {cap.id === "locate" && <div className="model-note">保存后，脚本找按钮时可向这个单独设置的模型发送截图，不再跟随「手机操作」的截图选项。</div>}
      </div>
    </Sheet>
  );
}
