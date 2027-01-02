import { convertFileSrc } from "@tauri-apps/api/core";
import type { Idea, SpaceProps } from "../../spaces/sdk";
import { loop } from "./api";
import { invoke } from "./transport";

type Bridge = NonNullable<SpaceProps["aigc"]>;
const isDemo = () => import.meta.env.DEV && "__mockEmit" in window;

function media(bytes: ArrayBuffer, fallback: string) {
  const signature = new TextDecoder().decode(bytes.slice(0, 12));
  const type = signature.includes("PNG")
    ? "image/png"
    : signature.includes("WEBP")
      ? "image/webp"
      : signature.includes("WAVE")
        ? "audio/wav"
        : signature.startsWith("\u001aE")
          ? "video/webm"
          : fallback;
  return new Blob([bytes], { type });
}

async function read(path: string, name: string) {
  const src = await loop.workspaceMedia(path);
  if (!src) throw Error("找不到原文件，请重新选择");
  const response = await fetch(isDemo() ? src : convertFileSrc(src));
  if (!response.ok) throw Error("无法读取 " + name);
  const data = await response.blob();
  return new File([data], name, { type: data.type });
}

const drops: Bridge["drops"] = (receive) => {
  const listener = (event: Event) => {
    const { paths, x, y } = (event as CustomEvent<{ paths: string[]; x: number; y: number }>).detail;
    receive(
      paths.map((path) => read(path, path.split(/[\\/]/).pop()!)),
      x,
      y,
    );
  };
  window.addEventListener("loop-aigc-drop", listener);
  return () => window.removeEventListener("loop-aigc-drop", listener);
};

export function aigcBridge(received: { name: string; from: string; path: string }[]): Bridge {
  return {
    demo: isDemo(),
    drops,
    async covers() {
      const ideas = await invoke<Idea[]>("creative_items", { action: "list" });
      return ideas.flatMap((i) =>
        i.cover?.startsWith("data:image/")
          ? [{ name: i.info?.title || i.note || "灵感 " + i.id, src: i.cover }]
          : [],
      );
    },
    assets: received
      .filter((a) =>
        /\.(jpe?g|png|webp|gif|bmp|avif|heic|heif|mp4|mov|webm|m4v|mkv|3gp|mp3|m4a|wav|ogg|aac|flac|opus)$/i.test(
          a.name,
        ),
      )
      .map((a) => ({ name: a.name, from: a.from, read: () => read(a.path, a.name) })),
    models: () => invoke("aigc_models"),
    async generate(request, images) {
      const bytes = await invoke<ArrayBuffer>("aigc_generate", { request, images });
      if (request.kind === "video") return new TextDecoder().decode(bytes);
      return media(bytes, request.kind === "image" ? "image/jpeg" : "audio/mpeg");
    },
    async video(id) {
      const bytes = await invoke<ArrayBuffer>("aigc_video", { id });
      return bytes.byteLength ? media(bytes, "video/mp4") : null;
    },
  };
}
