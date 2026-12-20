import type { PostCheck } from "../sdk";

export type ReviewAck = Record<string, boolean>;
export type CheckedEntry = { accountId: string; report: PostCheck };

/** A report with blocked rows can never be authorized. Review rows require an explicit current ack. */
export function canAuthorizeReport(report: PostCheck, accountId: string, ack: ReviewAck): boolean {
  const row = report.rows.find((item) => item.accountId === accountId);
  if (!row || row.blocked.length > 0) return false;
  return row.review.length === 0 || ack[accountId] === true;
}

/** Submit and the confirmation button must use the same all-target predicate. */
export function canAuthorizeBatch(entries: readonly CheckedEntry[], ack: ReviewAck): boolean {
  return entries.length > 0 && entries.every(({ accountId, report }) => canAuthorizeReport(report, accountId, ack));
}