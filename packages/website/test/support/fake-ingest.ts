import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { gunzipSync } from "node:zlib";

export type IngestItem = Record<string, unknown> & { type: string; name?: string };

/** A local stand-in for the telemetry ingest: records every item posted to it. Loopback only. */
export async function fakeIngest() {
  const items: IngestItem[] = [];
  const requests: { path: string; headers: Record<string, string | string[] | undefined> }[] = [];
  const server = createServer((request, response) => {
    requests.push({ path: request.url ?? "", headers: request.headers });
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks);
      const text = (request.headers["content-encoding"] === "gzip" ? gunzipSync(raw) : raw).toString("utf8");
      items.push(...((JSON.parse(text) as { items: IngestItem[] }).items ?? []));
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    host: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    items,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
