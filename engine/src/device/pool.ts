/**
 * 设备池（引擎接口契约 §1.1、P2-16）：一台设备同一时刻只能跑一条任务，多条任务在设备之间排队。
 * 池子只负责「谁在跑、下一个给谁」，不碰设备本身——真正跑任务的是注入的 run。
 * 轨迹按设备归类靠结果里的 deviceId 与运行自带的 device_id，池子不掺和存储。
 */

export interface PoolResult {
  taskId: string;
  deviceId: string;
  ok: boolean;
  error?: string;
}

export interface DevicePoolDeps<T> {
  devices: readonly string[];
  /** 引擎侧并发硬上限（契约 §4.2、D6）：宿主多给也不越过，默认 4 台。 */
  maxDevices?: number;
  run(deviceId: string, task: T): Promise<{ ok: boolean; error?: string }>;
}

const DEFAULT_MAX_DEVICES = 4;

export class DevicePool<T extends { id: string }> {
  private readonly deps: DevicePoolDeps<T>;
  private readonly maxDevices: number;

  constructor(deps: DevicePoolDeps<T>) {
    this.deps = deps;
    const cap = deps.maxDevices ?? DEFAULT_MAX_DEVICES;
    if (!Number.isInteger(cap) || cap < 1) {
      throw new Error(`maxDevices 必须是正整数，收到 ${deps.maxDevices}`);
    }
    this.maxDevices = cap;
  }

  /**
   * 把任务派给空闲设备：每个设备一个工作循环，取队列里的下一条。
   * 中止后不再取新任务，正在跑的跑完并照常返回——半路丢掉一条运行比等它收尾更糟。
   */
  async runAll(tasks: readonly T[], signal?: AbortSignal): Promise<PoolResult[]> {
    if (this.deps.devices.length === 0 || tasks.length === 0) return [];
    const queue = [...tasks];
    const results: PoolResult[] = [];
    const worker = async (deviceId: string): Promise<void> => {
      for (;;) {
        if (signal?.aborted) return;
        const task = queue.shift();
        if (!task) return;
        try {
          const r = await this.deps.run(deviceId, task);
          results.push({ taskId: task.id, deviceId, ok: r.ok, ...(r.error ? { error: r.error } : {}) });
        } catch (e) {
          results.push({ taskId: task.id, deviceId, ok: false, error: (e as Error).message });
        }
      }
    };
    await Promise.all(this.deps.devices.slice(0, this.maxDevices).map(worker));
    return results;
  }
}
