import { useEffect, useRef, useState } from "react";
import { convertFileSrc, isTauri } from "@tauri-apps/api/core";
import { loop } from "../api";
import { invoke } from "../transport";
import { Icon } from "./icons";
import "./mediaTile.css";

export const mediaType = (path: string) =>
  /\.(jpe?g|png|webp|gif|bmp|avif|heic|heif)$/i.test(path)
    ? "image"
    : /\.(mp4|mov|webm|3gp|mkv|m4v)$/i.test(path)
      ? "video"
      : null;

async function original(path: string) {
  const file = await loop.workspaceMedia(path);
  if (!file) throw Error();
  return isTauri() ? convertFileSrc(file) : file;
}

type Source = { url: string; video?: boolean };
const requests = new Map<string, Promise<Source>>();
function request(key: string, path: string, full: boolean, load?: () => Promise<string>) {
  const existing = requests.get(key);
  if (existing) return existing;
  const result = (async (): Promise<Source> => {
    if (load) {
      const url = await load();
      return { url, video: mediaType(path) === "video" && !!url && !url.startsWith("data:image") && !url.endsWith(".svg") };
    }
    const source = async () => ({ url: await original(path), video: mediaType(path) === "video" });
    if (full) {
      try {
        return await source();
      } catch {
        /* Use the poster when the original cannot be displayed. */
      }
    }
    try {
      const url = await invoke<string>("loop_exchange", { op: "thumbnail", data: { path } });
      if (!url) throw Error();
      return { url };
    } catch {
      return source();
    }
  })();
  requests.set(key, result);
  const clear = () => requests.delete(key);
  result.then(clear, clear);
  return result;
}

// Fetch on visibility. Never send a local path for a mobile tile.
export function MediaTile({
  path,
  version = "",
  full = false,
  load,
  identity,
  disabled = false,
}: {
  path: string;
  version?: string | number;
  full?: boolean;
  identity?: string;
  load?: () => Promise<string>;
  disabled?: boolean;
}) {
  const name = path.split(/[\\/]/).pop() || path;
  const node = useRef<HTMLSpanElement>(null);
  const type = mediaType(name);
  const key = JSON.stringify([identity, path, version, full, disabled]);
  const [result, set] = useState<{ key: string; source?: Source; fallback?: boolean }>();
  const current = result?.key === key ? result : undefined;
  const loader = useRef(load);
  loader.current = load;
  useEffect(() => {
    if (!node.current || !type || disabled) return;
    let alive = true;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      request(key, path, full, loader.current).then(
        (source) => {
          if (alive) set({ key, source });
        },
        () => {
          if (alive) set({ key });
        },
      );
    });
    observer.observe(node.current);
    return () => {
      alive = false;
      observer.disconnect();
    };
  }, [key]);
  const fail = () => {
    if (full && !current?.fallback && !load) {
      request(key + "poster", path, false).then(
        (source) => set({ key, source, fallback: true }),
        () => set({ key }),
      );
    } else set({ key });
  };
  const src = current?.source;
  const pending = type && !disabled && !current;
  return (
    <span
      ref={node}
      className={"media-tile" + (full ? " full" : "")}
      aria-busy={!!pending}
      title={type && current && !src?.url ? "无法预览 · " + name : name}
    >
      {src?.url ? (
        src.video ? (
          <video
            src={src.url + (full ? "" : "#t=0.1")}
            aria-label={name}
            controls={full}
            muted={!full}
            playsInline
            preload="metadata"
            onError={fail}
          />
        ) : (
          <img src={src.url} alt={name} draggable={false} onError={fail} />
        )
      ) : pending ? (
        <span role="status">…</span>
      ) : (
        <>
          <Icon name={type === "video" ? "play" : type || "file"} size={17} />
          <b>
            {type && !disabled ? "无法预览" : name.includes(".") ? name.split(".").pop()?.slice(0, 5).toUpperCase() : "文件"}
          </b>
        </>
      )}
      {type === "video" && src?.url && (!full || !src.video) && (
        <i>
          <Icon name="play" size={12} />
        </i>
      )}
    </span>
  );
}
