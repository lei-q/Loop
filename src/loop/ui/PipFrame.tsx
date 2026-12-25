import type { ReactNode } from "react";
import { Surface, type SurfaceControls, type Tone } from "../desktop/Surface";
import { Icon } from "./icons";

export function PipFrame({
  phoneId,
  mode,
  header,
  children,
  onError,
  tone,
  busy,
  status,
  reveal,
}: {
  phoneId: string;
  mode: "desktop" | "embedded" | "preview";
  header: ReactNode;
  children: ReactNode;
  onError: (error: unknown) => void;
  tone: Tone;
  busy: boolean;
  status: string;
  reveal?: number;
}) {
  const body = (controls?: SurfaceControls) => (
    <div className={`pip ${mode}`} data-file-target={phoneId}>
      <div className="hd" data-grip="" title={controls ? "拖到屏幕边缘自动隐藏 · 拖动边框等比缩放 · 双击恢复默认大小" : undefined}>
        {header}
        {controls && (
          <button
            className="ibtn pip-pin"
            title={controls.pinned ? "取消置顶" : "置顶"}
            aria-pressed={controls.pinned}
            onClick={controls.pin}
          >
            <Icon name="pin" size={15} />
          </button>
        )}
      </div>
      {children}
    </div>
  );
  if (mode === "embedded") return body();
  return (
    <Surface panel="phone" tone={tone} busy={busy} status={status} reveal={reveal} onError={onError}>
      {body}
    </Surface>
  );
}
