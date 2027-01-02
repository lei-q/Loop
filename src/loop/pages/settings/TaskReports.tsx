import { useState } from "react";
import { loop, type LearningFeedback, type ReportPreview, type ReportReceipt, type ReportRun } from "../../api";
import { UserError } from "../../ui/developerMode";

const outcomes: Record<string, string> = { success: "完成", fail: "失败", partial: "部分完成", aborted: "中止" };
const time = (ms: number) => new Date(ms).toLocaleString("zh-CN", { hour12: false });

export function TaskReports({ state }: { state: LearningFeedback }) {
  const [view, setView] = useState<"closed" | "pick" | "history">("closed");
  const [scope, setScope] = useState(state.scope || state.partitions[0]?.scope || "");
  const [recent, setRecent] = useState<ReportRun[]>([]);
  const [run, setRun] = useState("");
  const [preview, setPreview] = useState<ReportPreview>();
  const [training, setTraining] = useState(false);
  const [history, setHistory] = useState<ReportReceipt[]>([]);
  const [withdraw, setWithdraw] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const { destination, partitions } = state;

  function reset() {
    setError("");
    setNotice("");
    setTraining(false);
    setPreview(undefined);
    setWithdraw("");
  }
  async function perform(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  function pick(selected: string) {
    reset();
    setScope(selected);
    setView("pick");
    setRecent([]);
    void perform(async () => {
      const { recent } = await loop.taskDiagnostic(destination, { op: "list", scope: selected });
      if (!recent) throw Error("无法读取任务，请更新手机引擎");
      setRecent(recent);
      if (!recent.some((item) => item.key === run)) setRun(recent[0]?.key ?? "");
    });
  }
  function show() {
    reset();
    void perform(async () => {
      const { preview } = await loop.taskDiagnostic(destination, { op: "preview", scope, key: run });
      if (!preview) throw Error("无法生成预览，请重新读取");
      setPreview(preview);
    });
  }
  function submit() {
    if (!preview) return;
    void perform(async () => {
      const result = await loop.taskDiagnostic(destination, { op: "submit", scope, key: run, preview, training });
      if (!result.expiresAt) throw Error("请核对已提交材料");
      setNotice("已提交诊断材料 · " + preview.report.id.slice(-8) + " · 保留至 " + time(result.expiresAt));
      setView("closed");
      setPreview(undefined);
      setTraining(false);
    });
  }
  function submitted() {
    reset();
    setView("history");
    setHistory([]);
    void perform(async () => {
      const result = await loop.taskDiagnostic(destination, { op: "history" });
      if (!result.history) throw Error("无法读取已提交材料");
      setHistory(result.history);
    });
  }
  function remove() {
    void perform(async () => {
      await loop.taskDiagnostic(destination, { op: "withdraw", id: withdraw });
      setHistory(history.filter((h) => h.id !== withdraw));
      setWithdraw("");
      setNotice("诊断材料和相关授权已撤回");
    });
  }
  return (
    <div className="task-reports">
      <div className="set-preference">
        <div>
          手机任务诊断<small>单次提交，保留 7 天 · {destination}</small>
        </div>
        <div>
          <button className="btn sm" disabled={busy || !partitions.length} onClick={() => pick(scope)}>
            选择任务
          </button>
          <button className="plain" disabled={busy} onClick={submitted}>
            已提交材料
          </button>
        </div>
      </div>
      {view === "pick" && (
        <>
          <label>
            诊断范围
            <select className="input" value={scope} disabled={busy} onChange={(e) => pick(e.target.value)}>
              {partitions.map((p) => (
                <option key={p.scope} value={p.scope}>
                  {p.phone} · {p.app} · {p.scope.slice(-6)}
                </option>
              ))}
            </select>
          </label>
          {recent.length > 0 ? (
            <label>
              最近任务
              <select
                className="input"
                value={run}
                disabled={busy || !!preview}
                onChange={(e) => setRun(e.target.value)}
              >
                {recent.map((r) => (
                  <option key={r.key} value={r.key}>
                    {time(r.at)} · {outcomes[r.outcome]} · {r.steps} 步
                  </option>
                ))}
              </select>
            </label>
          ) : (
            !busy && !error && <p className="model-note">这个范围暂无可提交的已结束任务</p>
          )}
          {preview && (
            <>
              <p>本次提交内容</p>
              <pre className="md-code" tabIndex={0}>
                {JSON.stringify(preview.report, null, 2)}
              </pre>
              <p className="model-note">
                使用匿名安装身份发送以上材料、确认时间和授权记录，供维护人员排查本次任务。预览 15 分钟内有效。
              </p>
              <label>
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={training}
                  onChange={(e) => setTraining(e.target.checked)}
                />
                另行允许这份材料在保留期内用于模型训练
              </label>
            </>
          )}
          <div className="row">
            <button
              className="btn sm"
              disabled={busy}
              onClick={() => {
                reset();
                if (!preview) setView("closed");
              }}
            >
              取消
            </button>
            {run && recent.length > 0 && (
              <button className="btn sm" disabled={busy} onClick={show}>
                {preview ? "重新预览" : "预览诊断材料"}
              </button>
            )}
            {preview && (
              <button className="btn sm primary" disabled={busy} onClick={submit}>
                确认提交本次诊断
              </button>
            )}
          </div>
        </>
      )}
      {view === "history" && (
        <>
          {history.map((h) => (
            <div key={h.id} className="set-preference">
              <div>
                {time(h.receivedAt)} · {h.id.slice(-8)}
                <small>
                  {h.training ? "排查及训练" : "仅排查"} · 保留至 {time(h.expiresAt)}
                </small>
              </div>
              {withdraw === h.id ? (
                <div>
                  <button disabled={busy} className="plain" onClick={() => setWithdraw("")}>
                    取消
                  </button>
                  <button disabled={busy} className="btn sm danger" onClick={remove}>
                    确认撤回材料与授权
                  </button>
                </div>
              ) : (
                <button disabled={busy} className="btn sm" onClick={() => setWithdraw(h.id)}>
                  撤回这份材料
                </button>
              )}
            </div>
          ))}
          {!history.length && !busy && !error && <p className="model-note">暂无保留中的诊断材料</p>}
          <div className="row">
            <button
              className="btn sm"
              disabled={busy}
              onClick={() => {
                reset();
                setView("closed");
              }}
            >
              返回
            </button>
          </div>
        </>
      )}
      {busy && <p role="status">正在处理…</p>}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert"><UserError error={error} /></p>}
    </div>
  );
}
