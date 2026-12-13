/**
 * Node adapter of the attribution handlers (`attributionResponse` in `./index.ts`) for a custom site served by Node's
 * `http` module or Express/Connect. Hono, Bun.serve and Workers need no adapter (they already give a `Request`):
 *
 *   app.use("*", async (c, next) => (await attributionResponse(c.req.raw, opts)) ?? next());  // Hono
 *
 * The Node request and response are typed structurally (no `node:` imports), so this file typechecks anywhere.
 */
import { type AttributionHandlerOptions, attributionResponse } from "./index.ts";

type NodeRequest = {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  socket?: { encrypted?: boolean };
  on(event: "data", cb: (chunk: Uint8Array) => void): unknown;
  on(event: "end" | "error", cb: (e?: unknown) => void): unknown;
};
type NodeResponse = {
  statusCode: number;
  setHeader(name: string, value: string | string[]): unknown;
  end(): unknown;
};

/** A web `Request` of a Node request (`https` when the socket is TLS or `trustProto` and `x-forwarded-proto: https`). */
export async function toWebRequest(req: NodeRequest, trustProto = false): Promise<Request> {
  const h = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    for (const one of Array.isArray(v) ? v : [v]) h.append(k, one);
  }
  const proto =
    req.socket?.encrypted || (trustProto && h.get("x-forwarded-proto")?.split(",")[0]?.trim() === "https")
      ? "https"
      : "http";
  const method = req.method ?? "GET";
  let body: Uint8Array<ArrayBuffer> | undefined;
  if (method === "POST") {
    const chunks: Uint8Array[] = [];
    let size = 0;
    await new Promise<void>((resolve, reject) => {
      req.on("data", (c: Uint8Array) => {
        size += c.length;
        if (size <= 8192) chunks.push(c);
      });
      req.on("end", () => resolve());
      req.on("error", (e) => reject(e));
    });
    body = new Uint8Array(Math.min(size, 8192));
    let o = 0;
    for (const c of chunks) {
      body.set(c.subarray(0, body.length - o), o);
      o += c.length;
    }
  }
  return new Request(`${proto}://${h.get("host") ?? "localhost"}${req.url ?? "/"}`, {
    method,
    headers: h,
    ...(body && { body }),
  });
}

/** Writes a web `Response` without a body (the attribution routes have none) to a Node response. */
export function sendWebResponse(res: NodeResponse, response: Response): void {
  res.statusCode = response.status;
  const cookies = response.headers.getSetCookie();
  response.headers.forEach((v, k) => {
    if (k !== "set-cookie") res.setHeader(k, v);
  });
  if (cookies.length) res.setHeader("set-cookie", cookies);
  res.end();
}

/**
 * Connect/Express-style middleware: answers `/go/...` and `/touch`, calls `next()` for everything else.
 * `trustProto`: the server sits behind a proxy that sets `x-forwarded-proto` (cookies get `Secure`).
 */
export function nodeAttribution(opts: AttributionHandlerOptions & { trustProto?: boolean }) {
  return async (req: NodeRequest, res: NodeResponse, next: () => void): Promise<void> => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    if (!path.startsWith(`${opts.goPrefix ?? "/go"}/`) && path !== (opts.touchPath ?? "/touch")) return next();
    const response = await attributionResponse(await toWebRequest(req, opts.trustProto), opts);
    if (!response) return next();
    sendWebResponse(res, response);
  };
}
