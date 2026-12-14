import { SUPPORT_CHAT_PATH } from "@kit/support-chat";
import { SupportChat } from "@kit/support-chat/react";
import { env } from "cloudflare:workers";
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
import { SiteFooter } from "~/components/site-footer.tsx";
import { Button } from "~/components/ui/button.tsx";
import { WatchInit } from "~/components/watch-init.tsx";
import { type PublicConfig, publicConfig } from "~/lib/public-config.ts";
import { notFoundMeta } from "~/lib/seo.ts";
import { captureException } from "~/lib/telemetry.ts";
import type { Route } from "./+types/root";
import "./app.css";

export const links: Route.LinksFunction = () => [
  { rel: "icon", href: "/brand/kd-signature-icon.svg", type: "image/svg+xml" },
  { rel: "icon", href: "/icon.png", sizes: "512x512", type: "image/png" },
  { rel: "icon", href: "/favicon.ico", sizes: "any" },
  { rel: "apple-touch-icon", href: "/apple-touch-icon.png", sizes: "180x180" },
];

/** Public config for the browser: release and the watch ingest (production only; the site's only analytics). */
export function loader(): PublicConfig {
  return publicConfig(env);
}

export function shouldRevalidate() {
  return false;
}

export function Layout({ children }: { children: ReactNode }) {
  const config = useRouteLoaderData<PublicConfig>("root");
  return (
    <html className="dark" style={{ colorScheme: "dark" }} dir="ltr" lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        {/* Title, description, canonical, robots and social tags come from each route's meta() via ~/lib/seo. */}
        <Meta />
        <Links />
      </head>
      <body className="font-sans antialiased min-h-screen flex flex-col bg-background text-foreground">
        {/* Live chat (kit support-chat), production only: first in <body> so its tiny inline script paints the button
            with the first frame; the chat loads after the page's load event and an idle moment (never before the
            desk scene). LED white on the night page (the icon turns ink by contrast). */}
        {config?.environment === "production" ? (
          <SupportChat endpoint={SUPPORT_CHAT_PATH} launcher={{ color: "#f4f7ff", colorVars: ["--kd-chat"] }} />
        ) : null}
        <main className="w-full max-w-full flex-1 overflow-x-clip">{children}</main>
        {config ? <WatchInit config={config} /> : null}
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}

export default function App() {
  return <Outlet />;
}

/** 404 (night page with the footer; the site is night-only like the alley) and the error page. */
export function ErrorBoundary({ error }: Route.ErrorBoundaryProps) {
  const notFound = isRouteErrorResponse(error) && error.status === 404;
  if (!notFound && typeof window !== "undefined") captureException(error);
  if (notFound)
    return (
      <>
        {notFoundMeta().map((tag) => {
          const key = Object.values(tag).join(":");
          if ("title" in tag) return <title key={key}>{String(tag.title)}</title>;
          const { tagName, ...attrs } = tag as Record<string, string>;
          return tagName === "link" ? <link key={key} {...attrs} /> : <meta key={key} {...attrs} />;
        })}
        <section className="container mx-auto grid min-h-[70svh] max-w-2xl place-content-center px-4 py-16 text-center">
          <div className="glass-frosted rounded-2xl p-8 sm:p-12">
            <h1 className="text-5xl font-semibold">404</h1>
            <p className="mt-4 text-muted-foreground">The page you are looking for does not exist or has moved.</p>
            <Button asChild className="mt-8" size="lg">
              <Link to="/">Return home</Link>
            </Button>
          </div>
        </section>
        <SiteFooter />
      </>
    );
  return (
    <section className="container mx-auto grid min-h-[70svh] max-w-2xl place-content-center px-4 py-16 text-center">
      <div className="glass-frosted rounded-2xl p-8 sm:p-12">
        <h1 className="text-4xl font-semibold">Something went wrong</h1>
        <p className="mt-4 text-muted-foreground">The page could not load. Reload it or return to the homepage.</p>
        <div className="mt-8 flex flex-wrap justify-center gap-3">
          <Button onClick={() => window.location.reload()} type="button">
            Reload page
          </Button>
          <Button asChild variant="outline">
            <Link to="/">Go home</Link>
          </Button>
        </div>
      </div>
    </section>
  );
}
