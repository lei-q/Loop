/**
 * 运行与待确认动作的 id。
 *
 * 真机教训（P2-16 双设备验证）：只用毫秒时间戳做 id，两个进程在同一毫秒启动就会撞成同一个运行，
 * 两次运行的轨迹写进同一个文件（71 条事件里两个 device_id、两条 RunStarted）。
 * 所以时间戳后面必须跟随机位：同毫秒也不同 id。
 */

/** 进程内自增：4 位随机只防跨进程撞车，同进程连续生成靠它保证不重复。 */
let counter = 0;

/** 时间戳 + 4 位随机 + 4 位自增；random 可注入，便于测试。 */
export function idFor(prefix: string, now: number, random: () => number): string {
  const rand = Math.floor(random() * 0x1_0000).toString(16).padStart(4, "0");
  const seq = (counter++ & 0xffff).toString(16).padStart(4, "0");
  return `${prefix}-${now}-${rand}${seq}`;
}

export function newRunId(now: number = Date.now()): string {
  return idFor("task", now, Math.random);
}

export function newPendingActionId(now: number = Date.now()): string {
  return idFor("pa", now, Math.random);
}
