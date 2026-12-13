import { product } from "@khanhduy-portfolio/util/product";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { Button } from "~/components/ui/button.tsx";
import { fetchSession } from "~/lib/api.ts";
import { usePublicConfig } from "~/lib/use-public-config.ts";

/** The session lives on the API, so the header learns it in the browser: "Sign in" until a session is found. */
export function SiteHeader() {
  const { apiUrl } = usePublicConfig();
  const [signedIn, setSignedIn] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void fetchSession(apiUrl).then((session) => {
      if (!cancelled) setSignedIn(Boolean(session?.user));
    });
    return () => {
      cancelled = true;
    };
  }, [apiUrl]);
  return (
    <header className="border-b">
      <nav aria-label="Main" className="mx-auto flex h-14 max-w-5xl items-center justify-between px-4">
        <Link to="/" className="font-semibold">
          {product.name}
        </Link>
        <div className="flex items-center gap-2">
          <Button asChild variant="ghost" size="sm">
            <Link to="/pricing">Pricing</Link>
          </Button>
          <Button asChild size="sm">
            {signedIn ? <Link to="/account">Account</Link> : <Link to="/sign-in">Sign in</Link>}
          </Button>
        </div>
      </nav>
    </header>
  );
}
