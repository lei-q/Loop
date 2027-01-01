import type { QueuedMessage } from "../pages/chatStore";
import { Icon } from "./icons";
import "./chatQueue.css";

const labels = { starting: "提交中", waiting: "待发送", insert: "插入中", remove: "移除中" };

export function ChatQueue({ items, act, offline }: {
  items: QueuedMessage[];
  act: (key: string, action: "insert" | "remove") => void;
  offline?: boolean;
}) {
  if (!items.length) return null;
  return <div className="chat-queue" aria-label="追问队列" role="list" aria-live="polite">
    {items.map(({ key, text, status }) => {
      const disabled = offline || status !== "waiting";
      return <div key={key} role="listitem">
        <span>{labels[status]}</span>
        <div className="queued-text" title={text}>{text}</div>
        <button type="button" disabled={disabled} onClick={() => act(key, "insert")}
          title="立即发给 Loop，由它结合进度决定继续、调整或停止">插入</button>
        <button type="button" disabled={disabled} onClick={() => act(key, "remove")} title="移出队列" aria-label="移出队列">
          <Icon name="close" size={15}/>
        </button>
      </div>;
    })}
  </div>;
}
