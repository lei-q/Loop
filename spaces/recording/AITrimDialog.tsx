import { useEffect, useMemo, useRef, useState } from "react";
import { duration, type Project } from "./model";

type Candidate = {
  id: string;
  index: number;
  title: string;
  duration: number;
  reason: string;
};

function analyze(project: Project): Candidate[] {
  return project.scenes.flatMap((scene, index) => {
    if (!scene.take) return [];
    const text = `${scene.title}\n${scene.script}`;
    const marks = scene.take.clips.reduce((count, clip) => count + clip.marks.length, 0);
    const reason = marks > 0
      ? `录制时有 ${marks} 个打点`
      : /错误|口误|重来|重录|NG|删掉|不好|再来|错了/i.test(text)
      ? "标题或提词中包含重录提示"
      : duration(scene.take.clips) < 1200
        ? "段落很短，可能是试录或误触"
        : "未发现明显文字提示";
    return reason === "未发现明显文字提示" ? [] : [{ id: scene.id, index, title: scene.title || `第 ${index + 1} 段`, duration: duration(scene.take.clips), reason }];
  });
}

export function AITrimDialog({
  project,
  close,
  remove,
  report,
}: {
  project: Project;
  close: () => void;
  remove: (ids: string[]) => void;
  report: (candidates: Candidate[]) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const candidates = useMemo(() => analyze(project), [project]);
  const [checked, setChecked] = useState<string[]>(candidates.map((item) => item.id));
  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
    return () => {
      if (dialog.current?.open) dialog.current.close();
    };
  }, []);
  return (
    <dialog ref={dialog} className="rec-confirm rec-ai-dialog" aria-label="AI智能初剪" onCancel={close}>
      <div className="rec-row">
        <h2>AI 智能初剪</h2>
        <button type="button" className="btn sm gh rec-end" onClick={close}>关闭</button>
      </div>
      <p className="rec-note">先根据标题、提词和段落长度生成候选。确认后才会删除，分析文件可以交给后续 AI 编辑。</p>
      {candidates.length ? candidates.map((item) => (
        <label className="rec-ai-item" key={item.id}>
          <input
            type="checkbox"
            checked={checked.includes(item.id)}
            onChange={() => setChecked((ids) => ids.includes(item.id) ? ids.filter((id) => id !== item.id) : [...ids, item.id])}
          />
          <span><strong>{item.title}</strong><small>{(item.duration / 1000).toFixed(1)} 秒 · {item.reason}</small></span>
        </label>
      )) : <div className="rec-note">暂未发现明显错误段落，可以导出分析文件继续判断。</div>}
      <div className="rec-row rec-dialog-actions">
        <button className="btn" onClick={() => report(candidates)}>导出分析文件</button>
        <button className="btn pri" disabled={!checked.length} onClick={() => remove(checked)}>删除选中段落</button>
      </div>
    </dialog>
  );
}

export type { Candidate };
