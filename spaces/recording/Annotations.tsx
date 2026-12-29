import { useState } from "react";
import { clock, duration, type Clip } from "./model";

// The original picture tracks are never touched. Edits here remove the event
// across its full lifetime, including earlier frames already played.
export function Annotations({
  clips,
  locked,
  seek,
  save,
}: {
  clips: Clip[];
  locked: boolean;
  seek: (ms: number) => void;
  save: (clips: Clip[]) => void;
}) {
  const [removed, undo] = useState<Pick<Clip, "ink" | "marks">[]>();
  let offset = 0;
  const events = clips
    .flatMap((clip, i) => {
      const base = offset;
      offset += duration([clip]);
      const marks = clip.marks.flatMap((ms, j) =>
        ms >= clip.from && ms < clip.to
          ? [{ i, j, kind: "marks" as const, at: base + ms - clip.from, title: "标记" }]
          : [],
      );
      const drawings = clip.ink.flatMap((item, j) => {
        const start = item.points[0].at;
        if (start >= clip.to || (item.until ?? Infinity) <= clip.from) return [];
        return [{ i, j, kind: "ink" as const, at: base + Math.max(0, start - clip.from), title: item.tool }];
      });
      return [...marks, ...drawings];
    })
    .sort((a, b) => a.at - b.at);
  function remove(event?: (typeof events)[number]) {
    undo(clips.map(({ ink, marks }) => ({ ink, marks })));
    save(
      clips.map((clip, i) => {
        if (!event) return { ...clip, marks: [], ink: [] };
        if (event.i !== i) return clip;
        return event.kind === "marks"
          ? { ...clip, marks: clip.marks.filter((_, j) => j !== event.j) }
          : { ...clip, ink: clip.ink.filter((_, j) => j !== event.j) };
      }),
    );
  }
  if (!events.length && !removed) return null;
  return (
    <div className="rec-events">
      <div className="rec-row">
        <h3>标注与打点 · {events.length}</h3>
        {events.length > 0 && (
          <button className="btn sm gh rec-end" disabled={locked} onClick={() => remove()}>
            清空本段
          </button>
        )}
      </div>
      {removed && (
        <button
          className="btn sm"
          disabled={locked}
          onClick={() => {
            save(clips.map((c, i) => ({ ...c, ...removed[i] })));
            undo(undefined);
          }}
        >
          撤销删除
        </button>
      )}
      {events.map((e) => (
        <div className="rec-row" key={[e.i, e.kind, e.j].join("-")}>
          <button className="btn gh sm" disabled={locked} onClick={() => seek(e.at)}>
            {e.title} · {clock(e.at, true)}
          </button>
          <button
            className="btn sm gh rec-end"
            disabled={locked}
            aria-label={"删除" + e.title + " " + clock(e.at, true)}
            onClick={() => remove(e)}
          >
            删除
          </button>
        </div>
      ))}
    </div>
  );
}
