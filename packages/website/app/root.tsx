import { env } from "cloudflare:workers";
import { proxyHost } from "@kit/watch/kit/proxy";
import { type ReactNode, useMemo } from "react";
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
import { AnalyticsChoices } from "~/components/analytics-choices.tsx";
import { SiteFooter } from "~/components/site-footer.tsx";
import { SiteHeader } from "~/components/site-header.tsx";
import { ThemeProvider } from "~/components/theme-provider.tsx";
import { Button } from "~/components/ui/button.tsx";
import { WatchInit } from "~/components/watch-init.tsx";
import { portfolioAnalytics } from "~/lib/analytics-config.ts";
import type { PublicConfig } from "~/lib/public-config.ts";
import { notFoundMeta } from "~/lib/seo.ts";
import { captureException } from "~/lib/telemetry.ts";
import type { Route } from "./+types/root";
import "@fontsource-variable/geist";
import "./app.css";

export const links: Route.LinksFunction = () => [
  { rel: "icon", href: "/brand/kd-signature-icon.svg", type: "image/svg+xml" },
  { rel: "icon", href: "/icon.png", sizes: "512x512", type: "image/png" },
  { rel: "icon", href: "/favicon.ico", sizes: "any" },
];

/** Public config for the browser: release, GA4 (production vars only) and the watch ingest (production only). */
export function loader(): PublicConfig {
  return {
    environment: env.APP_ENV,
    release: env.APP_RELEASE,
    siteUrl: env.WEBSITE_URL,
    gaMeasurementId: env.GA_MEASUREMENT_ID ?? "",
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
  const analytics = useMemo(
    () => (config ? portfolioAnalytics(config.gaMeasurementId, config.siteUrl) : null),
    [config],
  );
  return (
    <html suppressHydrationWarning className="scroll-pt-28 md:scroll-pt-24" dir="ltr" lang="en-US">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        {/* Title, description, canonical, robots and social tags come from each route's meta() via ~/lib/seo. */}
        <Meta />
        <Links />
      </head>
      <body className="font-sans antialiased min-h-screen flex flex-col bg-background text-foreground">
        <ThemeProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange>
          <main className="w-full max-w-full flex-1 overflow-x-clip">{children}</main>
        </ThemeProvider>
        {analytics ? <AnalyticsChoices config={analytics} /> : null}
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

/** 404 (glass page with header and footer, as before) and the error page. */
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
        <SiteHeader />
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
