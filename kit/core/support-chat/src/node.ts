/**
 * Node adapter of `supportChatResponse` for a custom site on Node's `http` module or Express/Connect. Hono, Bun.serve
 * and Workers need none (they already give a `Request`):
 *
 *   app.use("*", async (c, next) => (await supportChatResponse(c.req.raw, chatOptions)) ?? next());  // Hono
 *   app.use(nodeSupportChat({ ...chatOptions, trustProto: true }));                                  // Express
 */
import { toWebRequest } from "../../attribution/src/node.ts";
import { type SupportChatOptions, supportChatResponse } from "./server.ts";

type NodeRequest = Parameters<typeof toWebRequest>[0];
type NodeResponse = {
  statusCode: number;
  setHeader(name: string, value: string | string[]): unknown;
  end(body?: string): unknown;
};

export function nodeSupportChat(options: SupportChatOptions & { trustProto?: boolean }) {
  return async (req: NodeRequest, res: NodeResponse, next: (error?: unknown) => void): Promise<void> => {
    try {
      const response = await supportChatResponse(await toWebRequest(req, options.trustProto), options);
      if (!response) return next();
      res.statusCode = response.status;
      const cookies = response.headers.getSetCookie();
      response.headers.forEach((v, k) => {
        if (k !== "set-cookie") res.setHeader(k, v);
      });
      if (cookies.length) res.setHeader("set-cookie", cookies);
      res.end(await response.text());
    } catch (error) {
      next(error);
    }
  };
}
