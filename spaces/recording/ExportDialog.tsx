import { useEffect, useRef, useState } from "react";
import { pictures, titleOf, type Mix, type Picture, type Titles, type Source } from "./model";

export function ExportDialog({
  sources,
  names,
  mix,
  close,
  start,
  fast,
}: {
  sources: Picture[];
  names: Titles;
  mix: Mix;
  close: () => void;
  start: (mix: Mix) => void;
  fast?: (source: Picture) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const initial = mix.main && sources.includes(mix.main) ? mix.main : sources[0];
  const [main, setMain] = useState<Picture>(initial);
  const [pip, setPip] = useState<Picture[]>(mix.pip.filter((key) => sources.includes(key) && key !== initial));
  const [compose, setCompose] = useState(true);
  const toggle = (key: Picture) => setPip((current) => (current.includes(key) ? current.filter((x) => x !== key) : [...current, key]));
  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
    return () => {
      if (dialog.current?.open) dialog.current.close();
    };
  }, []);
  return (
    <dialog ref={dialog} className="rec-confirm rec-export-dialog" aria-label="导出设置" onCancel={close}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          start({ ...mix, main, pip: compose ? pip.filter((key) => key !== main) : [] });
        }}
      >
        <div className="rec-row">
          <h2>导出设置</h2>
          <button type="button" className="btn sm gh rec-end" onClick={close}>关闭</button>
        </div>
        <p className="rec-note">选择主画面和需要一起合成的来源。未选中的视频源不会参与本次解码，能减少合成时间。</p>
        <label className="rec-row">
          <input type="checkbox" checked={compose} onChange={(e) => setCompose(e.target.checked)} />
          合并成一个画面输出
        </label>
        <label className="rec-row">
          主画面
          <select value={main} onChange={(e) => setMain(e.target.value as Picture)}>
            {sources.map((key) => <option key={key} value={key}>{titleOf(key, names)}</option>)}
          </select>
        </label>
        <fieldset disabled={!compose}>
          <legend>其他画面</legend>
          {sources.filter((key) => key !== main).map((key) => (
            <label className="rec-row" key={key}>
              <input type="checkbox" checked={pip.includes(key)} onChange={() => toggle(key)} />
              {titleOf(key, names)}
            </label>
          ))}
        </fieldset>
        <div className="rec-row rec-dialog-actions">
          {fast && <button type="button" className="btn" onClick={() => fast(main)}>快速导出主画面原片</button>}
          <button type="submit" className="btn pri">开始导出</button>
        </div>
      </form>
    </dialog>
  );
}

export function exportSources(projectSources: Source[]) {
  return pictures(Array.from(new Set(projectSources)));
}
