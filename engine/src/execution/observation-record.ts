import type { AnyTrajectoryEvent, BlobRef } from "../trajectory/events.ts";
import type { Observation } from "./loop.ts";
import type { RunRecorder } from "./run.ts";

/** 把一次观察写入轨迹：控件树与截图作为 blob 存入本次运行所属的作用域，事件里只保存引用。 */
export function recordObservation(rec: RunRecorder, obs: Observation, subgoalId: string | null, nodeId: string | null = null): AnyTrajectoryEvent {
  const tree: BlobRef | null = obs.raw?.treeXml ? rec.putBlob(new TextEncoder().encode(obs.raw.treeXml), "xml") : null;
  const frame: BlobRef | null = obs.raw?.png ? rec.putBlob(obs.raw.png, "png") : null;
  return rec.record({
    type: "ObservationTaken",
    source: "execution",
    causation_id: null,
    subgoal_id: subgoalId,
    payload: {
      frame,
      frame_source: "adb",
      frame_age_ms: 0,
      tree,
      tree_frame_skew_ms: null,
      package: obs.package,
      activity: obs.activity ?? "",
      fingerprint: obs.fingerprint,
      node_id: nodeId,
      temp_page_id: null,
      screen_visible: true,
      ...(obs.sketch ? { skeleton_sketch: obs.sketch } : {}),
      ...(obs.screen ? { screen: obs.screen } : {}),
    },
  });
}
