import type { ReleaseAction } from "../../../cloud/src/release.ts";
import type { EvolutionCloudService } from "../../../cloud/src/service.ts";
import { validReport } from "../../../cloud/src/evaluation.ts";

export type Overview = ReturnType<EvolutionCloudService["overview"]>;
export type CloudResult = { status: "connected"; data: Overview } |
  { status: "offline" | "unconfigured" | "denied" | "conflict" | "invalid"; error: string };

/** 凭据和服务地址仅在调试台服务端读取。浏览器只能选择固定的查询和发布操作。 */
export async function cloudReport(action?: ReleaseAction, base = process.env.LOOP_EVOLUTION_ORIGIN,
  token = process.env.LOOP_EVOLUTION_ADMIN_TOKEN): Promise<CloudResult> {
  if (!base || !token) return { status: "unconfigured", error: "尚未配置进化服务地址或管理凭据" };
  try {
    const url = new URL(base);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
        !(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"))) {
      return { status: "invalid", error: "进化服务地址无效" };
    }
    const request = (op?: ReleaseAction) => fetch(url.origin + "/v1/evolution/admin/" + (op ? "release" : "overview"), {
      method: op ? "POST" : "GET", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: op ? JSON.stringify(op) : undefined, redirect: "error", signal: AbortSignal.timeout(6000),
    });
    const check = async (res: Response): Promise<CloudResult | undefined> => {
      if (res.ok) return;
      if ([401, 403].includes(res.status)) return { status: "denied", error: "当前成员没有访问权限，请检查管理凭据或角色" };
      if (res.status === 409 || res.status === 400) {
        const info = await res.json();
        return { status: "conflict", error: String(info.error ?? "发布状态已变化，请刷新核对") };
      }
      throw new Error();
    };
    if (action) {
      if (action.action === "evaluate") {
        const overview = await request();
        const error = await check(overview);
        if (error) return error;
        const data = await overview.json() as Overview;
        const release = data.releases.find(r => r.bundleId === action.bundleId);
        if (data.actor.role !== "reviewer") return { status: "denied", error: "仅审核成员可以登记评测" };
        if (!release || !validReport(action.report, release.bundleId, release.digest, release.candidates)) {
          return { status: "invalid", error: "本机校验未通过，请核对报告字段与包摘要" };
        }
      }
      const issue = await check(await request(action));
      if (issue) return issue;
    }
    const res = await request();
    const issue = await check(res);
    if (issue) return issue;
    const data = await res.json();
    if (!data?.actor?.role || !data.counts || ![data.releases, data.versions, data.candidates, data.issues, data.audit].every(Array.isArray) ||
        !data.releases.every((r: Overview["releases"][number]) => Array.isArray(r.entries)) ||
        !data.issues.every((r: Overview["issues"][number]) => Array.isArray(r.candidates))) {
      return { status: "invalid", error: "云端返回的概览格式不完整" };
    }
    return { status: "connected", data };
  } catch {
    return { status: "offline", error: action ? "操作结果待核对，请先刷新云端状态" : "暂时无法连接进化服务" };
  }
}
