import type { Ctx } from "../LoopApp";

/** Account names use one navigation and one visual treatment across the main app. */
export function AccountLink({ ctx, id, label, className = "", stopPropagation = false }: { ctx: Ctx; id?: string | null; label: string; className?: string; stopPropagation?: boolean }) {
  if (!id) return <span className={className}>{label}</span>;
  return (
    <a className={`account-link ${className}`} href={`#account/${id}`} onClick={(e) => { e.preventDefault(); if (stopPropagation) e.stopPropagation(); ctx.go({ page: "acct", id }); }}>
      {label}
    </a>
  );
}
