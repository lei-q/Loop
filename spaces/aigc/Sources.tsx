import { useEffect, useRef, useState } from "react";
import type { Bridge } from "./board";
import { Icon, Tool } from "./Media";

export function Sources({
  bridge,
  add,
  pick,
  close,
}: {
  bridge: Bridge;
  add(files: Promise<File>[]): void;
  pick(): void;
  close(): void;
}) {
  const folder = useRef<HTMLInputElement>(null);
  const [covers, list] = useState<Awaited<ReturnType<Bridge["covers"]>>>();
  const [selected, choose] = useState<File[]>([]);
  const [error, fail] = useState("");
  const [tab, show] = useState("received");
  useEffect(() => {
    folder.current?.setAttribute("webkitdirectory", "");
    if (tab !== "creative") return;
    let dead = false;
    bridge
      .covers()
      .then((data) => {
        if (!dead) list(data);
      })
      .catch(() => {
        if (!dead) fail("暂时无法读取创意封面");
      });
    return () => {
      dead = true;
    };
  }, [tab]);

  return (
    <section className="ag-files ag-panel">
      <header>
        <strong>导入素材</strong>
        <Tool name="close" label="关闭素材" click={close} />
      </header>
      <button onClick={pick}>
        <Icon name="upload" />
        从电脑选择文件
      </button>
      <button onClick={() => folder.current?.click()}>
        <Icon name="folder" />
        从文件夹批量导入
      </button>
      <input
        type="file"
        multiple
        hidden
        ref={folder}
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          // Original Studio data roots also contain settings and a database. Only
          // consider media files from its generated and uploaded media directories.
          const studio = files.some((f) => /^[^/]+\/(uploads|media)\//.test(f.webkitRelativePath));
          const media = files.filter(
            (f) =>
              (!studio || /^[^/]+\/(uploads|media)\//.test(f.webkitRelativePath)) &&
              /\.(png|jpe?g|gif|webp|avif|bmp|heic|heif|mp4|mov|webm|mkv|3gp|m4v|mp3|wav|aac|ogg|m4a|opus|flac)$/i.test(
                f.name,
              ),
          );
          choose(media);
          fail(media.length ? "" : "所选目录没有可导入的媒体");
          e.target.value = "";
        }}
      />
      {!!selected.length && (
        <button className="ag-primary" onClick={() => add(selected.map((f) => Promise.resolve(f)))}>
          导入 {selected.length} 项 · {(selected.reduce((s, f) => s + f.size, 0) / 1048576).toFixed(1)} MB
        </button>
      )}
      {error && <p className="ag-error">{error}</p>}
      <div className="ag-source-tabs">
        {[
          ["received", "收到的文件"],
          ["creative", "创意封面"],
        ].map(([key, label]) => (
          <button
            key={key}
            aria-pressed={tab === key}
            onClick={() => {
              show(key);
              fail("");
            }}
          >
            {label}
          </button>
        ))}
      </div>
      {tab === "received" ? (
        bridge.assets.length ? (
          bridge.assets.map((a, i) => (
            <button key={i} onClick={() => add([a.read()])}>
              <span>
                {a.name}
                <small>{a.from}</small>
              </span>
              <Icon name="plus" />
            </button>
          ))
        ) : (
          <p>尚未收到图片、视频或音频</p>
        )
      ) : covers?.length ? (
        covers.map((c, i) => (
          <button
            key={i}
            onClick={() =>
              add([
                fetch(c.src)
                  .then((r) => r.blob())
                  .then(
                    (blob) =>
                      new File([blob], c.name.slice(0, 48) + "." + blob.type.split("/")[1], { type: blob.type }),
                  ),
              ])
            }
          >
            <img src={c.src} alt="" />
            <span>{c.name}</span>
            <Icon name="plus" />
          </button>
        ))
      ) : (
        !error && <p>{covers ? "创意空间暂无带封面的灵感" : "正在读取…"}</p>
      )}
    </section>
  );
}
