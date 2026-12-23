/**
 * Prints of the secrets a Worker holds, for a Worker no release compared yet: Cloudflare never returns a value, but a dev
 * session (what `wrangler dev --remote` opens) runs a probe with the Worker's own secrets, and the probe answers with
 * their keyed hashes (`secretPrint`). It uploads no version, deploys nothing and gets no traffic. The session inherits
 * from the LATEST uploaded version: the caller asks only when that is the one serving.
 */
import { randomBytes } from "node:crypto";
import { PRINT_LENGTH } from "./worker-secrets.ts";

const API = "https://api.cloudflare.com/client/v4";
const TIMEOUT_MS = 20_000;

const probe = (worker: string, names: string[], key: string) => `
const text = new TextEncoder();
export default { async fetch(request, env) {
  if (request.headers.get("x-probe-key") !== ${JSON.stringify(key)}) return new Response(null, { status: 404 });
  const prints = {};
  for (const name of ${JSON.stringify(names)}) {
    if (typeof env[name] !== "string") continue;
    const hmac = { name: "HMAC", hash: "SHA-256" };
    const raw = text.encode(${JSON.stringify(`${worker}/`)} + name);
    const mac = await crypto.subtle.sign("HMAC", await crypto.subtle.importKey("raw", raw, hmac, false, ["sign"]), text.encode(env[name]));
    prints[name] = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, ${PRINT_LENGTH});
  }
  return Response.json(prints);
} };`;

/** Name -> print. Throws when no session can be had (no API token in the environment, refused, timeout). */
export async function sessionPrints(worker: string, names: string[]): Promise<Record<string, string>> {
  const token = process.env.CLOUDFLARE_API_TOKEN;
  if (!token) throw new Error("CLOUDFLARE_API_TOKEN is not set");
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const api = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const headers = { authorization: `Bearer ${token}`, ...(init.headers as Record<string, string>) };
    const response = await fetch(`${API}${path}`, { ...init, headers, signal });
    const body = (await response.json()) as { success?: boolean; result?: T; errors?: { code?: number }[] };
    if (!body.success || body.result === undefined)
      throw new Error(`Cloudflare refused a dev session (${body.errors?.[0]?.code ?? response.status})`);
    return body.result;
  };
  let account = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!account) {
    const accounts = await api<{ id: string }[]>("/accounts");
    if (accounts.length !== 1) throw new Error("CLOUDFLARE_ACCOUNT_ID is not set");
    account = accounts[0]?.id;
  }
  const workers = `/accounts/${account}/workers`;
  const [session, zone] = await Promise.all([
    api<{ token: string; exchange_url?: string }>(`${workers}/subdomain/edge-preview`),
    api<{ subdomain: string }>(`${workers}/subdomain`),
  ]);
  const exchanged = session.exchange_url
    ? await fetch(session.exchange_url, { signal })
        .then((r) => r.json() as Promise<{ token?: string }>)
        .catch(() => undefined)
    : undefined;
  const key = randomBytes(24).toString("hex");
  const form = new FormData();
  const metadata = {
    main_module: "probe.mjs",
    bindings: [],
    compatibility_date: "2026-06-01",
    keep_bindings: ["secret_text"],
  };
  form.set("metadata", JSON.stringify(metadata));
  form.set("probe.mjs", new File([probe(worker, names, key)], "probe.mjs", { type: "application/javascript+module" }));
  form.set("wrangler-session-config", JSON.stringify({ workers_dev: true, minimal_mode: true }));
  const preview = await api<{ preview_token: string }>(`${workers}/scripts/${worker}/edge-preview`, {
    method: "POST",
    body: form,
    headers: { "cf-preview-upload-config-token": exchanged?.token ?? session.token },
  });
  const headers = { "cf-workers-preview-token": preview.preview_token, "x-probe-key": key };
  for (let attempt = 1; ; attempt++) {
    const response = await fetch(`https://${worker}.${zone.subdomain}.workers.dev/`, {
      headers,
      redirect: "manual",
      signal,
    });
    if (response.ok) return (await response.json()) as Record<string, string>;
    if (attempt === 5) throw new Error(`the dev session answered ${response.status}`);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}
