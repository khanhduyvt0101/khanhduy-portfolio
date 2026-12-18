// Allow only defined audit fields and opaque identifiers.
/** Supported security events. */
export type AuditAction =
  | "sign_in"
  | "role_change"
  | "api_key_create"
  | "api_key_revoke"
  | "payment_transition"
  | "account_delete"
  | "admin_read";

/** Emit a minimal audit event without email addresses. */
export function audit(
  track: (event: string, props: Record<string, string | number | boolean>) => void,
  {
    actor,
    action,
    target,
    outcome,
  }: {
    actor: string;
    action: AuditAction;
    target: string;
    outcome: "ok" | "refused" | "error";
  },
) {
  if (actor.includes("@") || target.includes("@")) throw new Error("opaque IDs required");
  track("audit", { actor, action, target, outcome });
}
