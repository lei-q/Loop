import { useEffect, useRef, useState } from "react";
import type { CanvasKind, CanvasModel, CanvasRequest } from "../sdk";
import { type Bridge, type Card, generate, types } from "./board";
import { Icon, Media, Tool } from "./Media";

const defaults: CanvasRequest = {
  kind: "image",
  prompt: "",
  model: "",
  ratio: "1:1",
  seconds: 5,
  resolution: "720p",
  voice: "alloy",
};
let draft = defaults;

export function Composer({
  bridge,
  refs,
  close,
  remove,
  created,
  initial,
  viewport,
}: {
  bridge: Bridge;
  refs: Card[];
  close(): void;
  remove(id: string): void;
  created(id: string): void;
  initial?: CanvasRequest;
  viewport: { x: number; y: number };
}) {
  const [params, set] = useState(
    initial || (refs.length && draft.kind === "audio" && !draft.prompt ? defaults : draft),
  );
  const [models, list] = useState<CanvasModel[]>();
  const [error, fail] = useState("");
  const [tick, reload] = useState(0);
  const lock = useRef(false);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    let dead = false;
    fail("");
    bridge
      .models()
      .then((ms) => {
        if (!dead) list(ms);
      })
      .catch((e) => {
        if (!dead) fail(String(e));
      });
    return () => {
      dead = true;
    };
  }, [tick]);
  useEffect(() => {
    input.current?.focus();
  }, []);
  function change(update: Partial<CanvasRequest>) {
    draft = { ...params, ...update };
    set(draft);
  }
  const { kind, prompt } = params;
  const available = models?.filter((m) => m.kind === kind);
  const model = available?.find((m) => m.id === params.model) ?? available?.[0];
  const tiers = Object.keys(model?.rates ?? {});
  const resolution = tiers.includes(params.resolution) ? params.resolution : tiers[0] || "720p";
  const price = model?.rates[resolution] ?? model?.unit;
  const units = kind === "video" ? params.seconds : kind === "audio" ? [...prompt.trim()].length : 1;
  const cost =
    price == null || !units ? "按平台实际用量计费" : "预计 " + Number((price * units).toPrecision(4)) + " 点";
  const images = kind === "audio" ? [] : refs;
  const limit = kind === "video" ? 1 : 4;
  const hint =
    images.length > limit
      ? "最多选择 " + limit + " 张参考图"
      : error || (models && !model ? "暂无可用的" + (kind === "audio" ? "配音" : types[kind]) + "模型" : "");
  function submit() {
    if (!model || hint || !prompt.trim() || lock.current) return;
    lock.current = true;
    const req = { ...params, prompt: prompt.trim(), resolution, model: model.id };
    const id = generate(bridge, req, images, viewport);
    draft = { ...req, prompt: "" };
    created(id);
  }
  return (
    <div className="ag-compose ag-panel">
      <header>
        {(["image", "video", "audio"] as CanvasKind[]).map((k) => (
          <button
            key={k}
            aria-pressed={k === kind}
            onClick={() => {
              if (k !== kind) change({ kind: k, model: "", ratio: k === "video" ? "16:9" : "1:1" });
            }}
          >
            <Icon name={k} />
            {k === "audio" ? "配音" : types[k]}
          </button>
        ))}
        <Tool name="close" click={close} label="收起生成面板" />
      </header>
      {images.length > 0 && (
        <div className="ag-refs">
          {images.map((c) => (
            <button key={c.id} title={"移除参考图 " + c.name} onClick={() => remove(c.id)}>
              <Media card={c} small />
              <Icon name="close" size={14} />
            </button>
          ))}
          <small>{kind === "image" ? "参考图 " + images.length + " / 4" : "首帧 · 按画幅居中裁切"}</small>
        </div>
      )}
      <textarea
        ref={input}
        rows={2}
        maxLength={4096}
        value={prompt}
        onChange={(e) => change({ prompt: e.target.value })}
        placeholder={
          kind === "audio"
            ? "输入要朗读的文案…"
            : kind === "video"
              ? "描述画面、动作和镜头变化…"
              : images.length
                ? "描述想保留或改变的部分…"
                : "描述想生成的图片，也可以在画布上选参考图…"
        }
        onKeyDown={(e) => {
          if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.nativeEvent.isComposing) submit();
        }}
      />
      <div className="ag-params">
        {model && (
          <select aria-label="模型" value={model.id} onChange={(e) => change({ model: e.target.value })}>
            {available?.map((m) => (
              <option key={m.id}>{m.id}</option>
            ))}
          </select>
        )}
        {kind === "audio" ? (
          <select aria-label="音色" value={params.voice} onChange={(e) => change({ voice: e.target.value })}>
            {["alloy", "echo", "fable", "nova", "onyx", "shimmer"].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        ) : (
          <select aria-label="画幅" value={params.ratio} onChange={(e) => change({ ratio: e.target.value })}>
            {["1:1", "3:4", "4:3", "16:9", "9:16"].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        )}
        {kind === "video" && (
          <>
            <select
              aria-label="时长"
              value={params.seconds}
              onChange={(e) => change({ seconds: Number(e.target.value) })}
            >
              {[3, 4, 5, 6, 8, 10, 12, 15].map((v) => (
                <option value={v} key={v}>
                  {v} 秒
                </option>
              ))}
            </select>
            <select
              aria-label="分辨率"
              value={resolution}
              onChange={(e) => change({ resolution: e.target.value })}
            >
              {(tiers.length ? tiers : [resolution]).map((v) => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </>
        )}
      </div>
      <footer>
        {hint ? (
          <span className="ag-error">
            {hint}{" "}
            {(!model || error) && (
              <button
                onClick={() => {
                  list(undefined);
                  reload(tick + 1);
                }}
              >
                重新获取
              </button>
            )}
          </span>
        ) : (
          <small>
            {!models
              ? "正在获取模型…"
              : bridge.demo
                ? "演示素材 · 不扣点"
                : cost + (kind === "video" ? " · 提交后可能计费" : "")}
          </small>
        )}
        <button className="ag-primary" disabled={!!hint || !model || !prompt.trim()} onClick={submit}>
          生成{kind === "audio" ? "配音" : types[kind]}
          <Icon name="arrow" size={16} />
        </button>
      </footer>
    </div>
  );
}
