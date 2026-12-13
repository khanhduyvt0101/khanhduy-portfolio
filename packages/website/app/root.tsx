import { apiPaths } from "@khanhduy-portfolio/util/api";
import { env } from "cloudflare:workers";
import { SupportChat } from "@kit/support-chat/react";
import { proxyHost } from "@kit/watch/kit/proxy";
import type { ReactNode } from "react";
import {
  isRouteErrorResponse,
  Link,
  Links,
  Meta,
  Outlet,
  Scripts,
  ScrollRestoration,
  useRouteLoaderData,
} from "react-router";
import { WatchInit } from "~/components/watch-init.tsx";
import type { PublicConfig } from "~/lib/public-config.ts";
import { captureException, isTrackingAllowed } from "~/lib/telemetry.ts";
import type { Route } from "./+types/root";
import "./app.css";

export const links: Route.LinksFunction = () => [{ rel: "icon", href: "/favicon.svg", type: "image/svg+xml" }];

/** Public config for the browser: API origin, release, and the watch ingest (present in production only). */
export function loader(): PublicConfig {
  return {
    apiUrl: env.API_URL,
    environment: env.APP_ENV,
    release: env.APP_RELEASE,
    watch:
      env.APP_ENV === "production" && env.WATCH_KEY && env.WATCH_HOST
        ? {
            key: env.WATCH_KEY,
            // first-party ingest path (workers/app.ts) when it is on and has its secret, else watch's own host
            host: env.WATCH_PROXY === "1" && env.WATCH_PROXY_SECRET ? proxyHost(env.WEBSITE_URL) : env.WATCH_HOST,
          }
        : null,
  };
}

export function shouldRevalidate() {
  return false;
}

export function Layout({ children }: { children: ReactNode }) {
  const config = useRouteLoaderData<PublicConfig>("root");
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        {/* Title, description, canonical, robots and social tags come from each route's meta() via ~/lib/seo. */}
        <Meta />
        <Links />
      </head>
      <body className="flex min-h-dvh flex-col">
        {children}
        {config ? <WatchInit config={config} /> : null}
        {/* Live chat (kit/core/support-chat): loads after idle, its launcher never covers the page; the API
            answers no config outside production. Routes without launcher: `launcher={{ hideOn: ["/checkout"] }}`. */}
        {config ? (
          <SupportChat endpoint={`${config.apiUrl}${apiPaths.supportChat}`} consent={isTrackingAllowed} />
        ) : null}
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  return <Outlet />;
}

export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  const notFound = isRouteErrorResponse(error) && error.status === 404;
  if (!notFound && typeof window !== "undefined") captureException(error);
  return (
    <main className="mx-auto flex max-w-md flex-1 flex-col items-start justify-center gap-4 px-4 py-24">
      <h1 className="text-2xl font-semibold">{notFound ? "Page not found" : "Something went wrong"}</h1>
      <p className="text-muted-foreground">
        {notFound ? "The page you asked for does not exist." : "The error was reported. Please try again."}
      </p>
      <Link to="/" className="underline underline-offset-4">
        Back to the home page
      </Link>
    </main>
  );
}
