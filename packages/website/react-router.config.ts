import type { Config } from "@react-router/dev/config";

/** Server-rendered on the Worker (`workers/app.ts`); routes in `app/routes.ts`. */
export default {
  ssr: true,
  // all routes come with the page's scripts: asking for them on the way would wake the renderer
  routeDiscovery: { mode: "initial" },
} satisfies Config;
