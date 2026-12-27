import type { AnyTrajectoryEvent, BlobRef } from "../trajectory/events.ts";
import { isCaptureScreen } from "../shared/screen-privacy.ts";
import type { Observation } from "./loop.ts";
import type { RunRecorder } from "./run.ts";
import { pageFeatures } from "./page-features.ts";

/** 把一次观察写入轨迹：控件树与截图作为 blob 存入本次运行所属的作用域，事件里只保存引用。 */
export function recordObservation(rec: RunRecorder, obs: Observation, subgoalId: string | null, nodeId: string | null = null): AnyTrajectoryEvent {
  const hidden = isCaptureScreen(obs);
  const raw = hidden ? undefined : obs.raw;
  const features = !hidden && raw?.treeXml ? pageFeatures(obs) : undefined;
  const tree: BlobRef | null = raw?.treeXml ? rec.putBlob(new TextEncoder().encode(raw.treeXml), "xml") : null;
  const frame: BlobRef | null = raw?.png ? rec.putBlob(raw.png, "png") : null;
  const at = obs.stream?.frameAtMs ?? obs.timings?.startedAtMs;
  return rec.record({
    type: "ObservationTaken",
    source: "execution",
    causation_id: null,
    subgoal_id: subgoalId,
    payload: {
      frame,
      frame_source: obs.stream ? "stream" : "adb",
      // ADB 只能确定读屏开始时刻，作为帧龄上界。未知时保留缺测。
      frame_age_ms: frame && at ? Math.max(0, Date.now() - at) : null,
      ...(obs.timings ? { timings: obs.timings } : {}),
      tree,
      tree_frame_skew_ms: obs.stream?.skewMs ?? null,
      package: obs.package,
      activity: obs.activity ?? "",
      fingerprint: obs.fingerprint,
      node_id: nodeId,
      temp_page_id: null,
      screen_visible: !hidden,
      ...(features ? { features } : {}),
      ...(obs.sketch ? { skeleton_sketch: obs.sketch } : {}),
      ...(obs.screen ? { screen: obs.screen } : {}),
    },
  });
}
