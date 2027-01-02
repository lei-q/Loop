import { useEffect, useState, type ReactNode } from "react";
import { file, types, type Card } from "./board";

const icons = {
  pointer: "M5 3 20 13l-7 1-4 7Z",
  hand: "M7 12V5a1.6 1.6 0 0 1 3.2 0v6-7.5a1.6 1.6 0 0 1 3.2 0V11 5a1.6 1.6 0 0 1 3.2 0v7-4a1.6 1.6 0 0 1 3.2 0v6c0 10-10 10-13 5l-4-6c-1-2 1-3 2.5-2L7 13",
  image:
    "M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2ZM3 17l6-6 6 6 3-3 3 3M16 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0",
  video: "M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Zm6 4 5 3-5 3Z",
  audio: "M3 10v4m4.5-8v12M12 3v18m4.5-14v10M21 9v6",
  upload: "M12 16V3m-5 5 5-5 5 5M4 15v4q0 2 2 2h12q2 0 2-2v-4",
  folder: "M3 19V5a1 1 0 0 1 1-1h5l3 3h8a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1ZM3 10h18",
  plus: "M5 12h14M12 5v14",
  minus: "M5 12h14",
  close: "M6 6l12 12M18 6 6 18",
  fit: "M3 9V4h5m8 0h5v5m0 6v5h-5m-8 0H3v-5M8 9h8v6H8Z",
  undo: "M9 5 3 11l6 6m-6-6h11q7 0 7 8",
  redo: "M15 5l6 6-6 6m6-6H10q-7 0-7 8",
  arrow: "M12 20V4m-7 7 7-7 7 7",
  download: "M12 3v13m-5-5 5 5 5-5M4 17v3h16v-3",
  delete: "M3 6h18M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7m4-7v7",
  check: "m4 12 5 5L20 6",
  group: "M4 4h12v12H4ZM8 16v4h12V8h-4",
  grid: "M4 4h6v6H4Zm10 0h6v6h-6ZM4 14h6v6H4Zm10 0h6v6h-6Z",
  expand: "M4 10V4h6m4 0h6v6m0 4v6h-6m-4 0H4v-6",
  spark: "M10 3q0 9-8 10 8 1 8 9 1-8 9-9-8-1-9-10ZM19 2v6m-3-3h6",
  crop: "M6 3v4H3m18 14h-4v-4M3 17h4v4M18 3v4h3M7 7h10v10H7Z",
  paint: "M4 17q-1 3 2 3 2 0 3-3 1-4 5-5 3-1 3-4a5 5 0 0 0-5-5H7a4 4 0 0 0-4 4q0 2 2 2 2-2 2-2",
  compare: "M3 5h8v14H3ZM13 5h8v14h-8M6 9h2m8 0h2M6 13h2m8 0h2",
  branch: "M5 4v11q0 5 5 5h9M5 4h14M15 1l3 3-3 3",
  help: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0ZM9 9a3 3 0 1 1 5 2c-1 1-2 1-2 3m0 3v.1",
};
export function Icon({ name, size = 18 }: { name: keyof typeof icons; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d={icons[name]} />
    </svg>
  );
}
export function Tool({
  name,
  label,
  click,
  active,
  disabled,
  children,
}: {
  name: keyof typeof icons;
  label: string;
  click: () => void;
  active?: boolean;
  disabled?: boolean;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      className={"ag-tool" + (children ? " ag-wide" : "")}
      title={label}
      aria-label={label}
      aria-pressed={active}
      onClick={click}
      disabled={disabled}
    >
      <Icon name={name} />
      {children}
    </button>
  );
}

export async function download(c: Card) {
  const a = document.createElement("a");
  const url = URL.createObjectURL(await file(c.id));
  a.href = url;
  a.download = c.name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export function Media({ card, small = false }: { card: Card; small?: boolean }) {
  const [url, set] = useState("");
  const [failed, fail] = useState(false);
  useEffect(() => {
    let dead = false,
      src = "";
    file(card.id)
      .then((data) => {
        if (dead) return;
        src = URL.createObjectURL(data);
        set(src);
      })
      .catch(() => {
        if (!dead) fail(true);
      });
    return () => {
      dead = true;
      if (src) URL.revokeObjectURL(src);
    };
  }, [card.id]);
  if (failed) return <span className="ag-error">无法预览，请下载原文件查看</span>;
  if (!url) return <span className="ag-spin" role="status" aria-label="读取中" />;
  const common = { src: url, onError: () => fail(true), draggable: false };
  if (card.kind === "image") return <img {...common} alt={card.name} />;
  if (card.kind === "video") return <video {...common} playsInline controls={!small} preload="metadata" />;
  return (
    <div className="ag-audio">
      <div>
        <Icon name="audio" size={26} />
        <strong>{card.name}</strong>
      </div>
      {!small && <audio {...common} controls preload="metadata" />}
    </div>
  );
}

export function Empty({ select }: { select: () => void }) {
  return (
    <div className="ag-empty">
      <div className="ag-deck" aria-hidden>
        <span>
          <Icon name="audio" size={29} />
        </span>
        <span>
          <Icon name="video" size={32} />
        </span>
        <span>
          <Icon name="image" size={39} />
        </span>
      </div>
      <h2>从一份素材或一句话开始</h2>
      <p>拖入图片、视频、音频，或在下方直接生成</p>
      <button className="ag-primary" onClick={select}>
        <Icon name="upload" />
        导入素材
      </button>
    </div>
  );
}

export function Preview({ card, close, save, reuse }: { card: Card; close(): void; save(): void; reuse(): void }) {
  return (
    <div className="ag-shade" onClick={close}>
      <section
        className="ag-preview ag-panel"
        role="dialog"
        aria-label="预览素材"
        onClick={(e) => e.stopPropagation()}
      >
        <header>
          <Icon name={card.kind} />
          <strong>{card.name}</strong>
          <Tool name="close" label="关闭预览" click={close} />
        </header>
        <div className="ag-full">
          <Media card={card} />
        </div>
        {card.request && (
          <div className="ag-details">
            <p>{card.request.prompt}</p>
            <small>
              {[
                types[card.kind],
                card.request.model,
                card.kind === "audio" ? card.request.voice : card.request.ratio,
                card.kind === "video" ? card.request.seconds + " 秒 · " + card.request.resolution : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </small>
          </div>
        )}
        <footer>
          {card.request && <button onClick={reuse}>沿用参数</button>}
          <button className="ag-primary" onClick={save}>
            <Icon name="download" />
            下载原文件
          </button>
        </footer>
      </section>
    </div>
  );
}
