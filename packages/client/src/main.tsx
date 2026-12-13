import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app.tsx";
import { createApi, OrpcProvider, queryUtils } from "./lib/api.ts";
import { authClient } from "./lib/auth.ts";
import { configFor } from "./lib/config.ts";
import { initTelemetry } from "./lib/telemetry.ts";

const config = configFor(window.location.origin, __APP_RELEASE__);
initTelemetry(config);
const queryClient = new QueryClient();
const orpc = queryUtils(createApi(config.apiUrl));
const auth = authClient(config.apiUrl);

const root = document.getElementById("root");
if (root)
  createRoot(root).render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <OrpcProvider value={orpc}>
          <App config={config} auth={auth} />
        </OrpcProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
