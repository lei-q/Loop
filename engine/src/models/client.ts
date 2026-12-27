import type { ModelRole } from "../trajectory/events.ts";
import type { ModelErrorKind } from "./errors.ts";

/**
 * 模型调用的端口与数据（不依赖 pi）。
 * 适配层（pi-client.ts）实现 ModelClient；其余代码只依赖这里的类型。
 */
export type { ModelRole };

export type Part = { type: "text"; text: string } | { type: "image"; data: Uint8Array; mimeType: string };

export interface ModelRequest {
  decisionSchema?: Record<string, unknown>;
  onDecisionText?: (text: string) => void;
  role?: ModelRole;
  system: string;
  parts: Part[];
  maxTokens?: number;
}

/** 一次调用的结果；服务商报错与超时都不抛异常，用 ok=false 表示。 */
export interface ModelResponse {
  ok: boolean;
  text: string;
  error: string | null;
  model: string;
  /** 路由层各次尝试中已知的累计用量。 */
  tokens: { input: number; output: number };
  /** 重试过程中有请求未返回用量。 */
  incompleteUsage?: boolean;
  attempts?: number;
  /** 按配置的单价算出的费用（美元）；未配置单价时为 0。 */
  cost: number;
  latencyMs: number;
  timedOut: boolean;
  /** 这次响应是「输出被截断后重试一次」的结果。 */
  retried?: boolean;
  /** 服务商说额度 / 余额用尽：不是网络故障，重试没有意义，失败归因要单独标出来。 */
  quotaExhausted?: boolean;
  /** 失败时的错误类别（errors.ts 分类）；成功时不带。 */
  errorKind?: ModelErrorKind;
}

export interface ClientResult {
  text: string;
  error: string | null;
  tokens: { input: number; output: number };
  cost: number;
}

/** 服务商客户端端口：发出一次请求；signal 触发时应尽快结束。 */
export interface ModelClient {
  complete(req: ModelRequest, signal: AbortSignal): Promise<ClientResult>;
}
