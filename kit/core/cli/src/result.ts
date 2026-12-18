/** The output contract of every command (docs/ARCHITECTURE.md section 6). */
export type Status = "ok" | "action_required" | "error";

/** The exit table of docs/standards/cli.md (the same as core/cli-kit; test/cli-contract.test.ts keeps them equal). */
export const EXIT = { ok: 0, internal: 1, login: 2, human: 3, confirm: 4, checks: 5, skip: 75 } as const;

export interface Result {
  status: Status;
  reason: string;
  data: Record<string, unknown>;
  /** Ready-to-run commands. */
  next: string[];
  /** Process exit code. */
  code: number;
  /** One line for people on success; the failing part on failure. Not part of the JSON output. */
  human?: string;
}

export function ok(data: Record<string, unknown>, human: string, next: string[] = []): Result {
  return { status: "ok", reason: "", data, next, code: EXIT.ok, human };
}

/** Something is left to do. `code` 0 when an agent can do it, 3 when a human must, 4 when a confirmation is needed. */
export function actionRequired(
  reason: string,
  data: Record<string, unknown>,
  next: string[] = [],
  code: number = EXIT.ok,
  human?: string,
): Result {
  return { status: "action_required", reason, data, next, code, human: human ?? reason };
}

export function fail(
  reason: string,
  code: number = EXIT.internal,
  data: Record<string, unknown> = {},
  next: string[] = [],
  human?: string,
): Result {
  return { status: "error", reason, data, next, code, human: human ?? reason };
}

/** Thrown anywhere in a command to end it with an error result. */
export class KitError extends Error {
  readonly code: number;
  readonly data: Record<string, unknown>;
  readonly next: string[];
  constructor(reason: string, code: number = EXIT.internal, data: Record<string, unknown> = {}, next: string[] = []) {
    super(reason);
    this.code = code;
    this.data = data;
    this.next = next;
  }
}

export function toJson(result: Result): string {
  return JSON.stringify({ status: result.status, reason: result.reason, data: result.data, next: result.next });
}
