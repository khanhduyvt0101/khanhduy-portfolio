import type { Config } from "@react-router/dev/config";

/** Server-rendered on the Worker (`workers/app.ts`); routes in `app/routes.ts`. */
export default {
  ssr: true,
} satisfies Config;
