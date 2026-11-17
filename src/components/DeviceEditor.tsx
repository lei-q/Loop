import { useState } from "react";
import { api, Device } from "../lib/api";

export function DeviceEditor({ device, onClose }: { device: Device; onClose: (changed: boolean) => void }) {
  const [alias, setAlias] = useState(device.alias);
  const [group, setGroup] = useState(device.groupName);
  const [tags, setTags] = useState(device.tags.join(", "));
  const [note, setNote] = useState(device.note);

  const save = async () => {
    await api.saveDeviceMeta({
      serial: device.serial,
      alias: alias.trim(),
      groupName: group.trim(),
      tags: tags.split(/[,，]/).map((t) => t.trim()).filter(Boolean),
      note,
      remoteAddr: device.remoteAddr,
    });
    onClose(true);
  };

  const forget = async () => {
    if (!confirm("从列表中移除该设备的记录？")) return;
    if (device.transport === "tcp") await api.disconnectRemote(device.serial).catch(() => {});
    await api.forgetDevice(device.serial);
    onClose(true);
  };

  return (
    <div className="modal-bg" onClick={() => onClose(false)}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h3>设备信息</h3>
        <div className="kv">
          <span>序列号</span>
          <code>{device.serial}</code>
          <span>型号</span>
          <span>{device.model ?? "-"}</span>
        </div>
        <label>别名<input value={alias} onChange={(e) => setAlias(e.target.value)} placeholder="如：抖音-美食号" /></label>
        <label>分组<input value={group} onChange={(e) => setGroup(e.target.value)} placeholder="如：A 组" /></label>
        <label>标签<input value={tags} onChange={(e) => setTags(e.target.value)} placeholder="逗号分隔" /></label>
        <label>备注<textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} /></label>
        <div className="row end">
          <button className="danger" onClick={forget}>移除</button>
          <span className="grow" />
          <button onClick={() => onClose(false)}>取消</button>
          <button className="primary" onClick={save}>保存</button>
        </div>
      </div>
    </div>
  );
}
