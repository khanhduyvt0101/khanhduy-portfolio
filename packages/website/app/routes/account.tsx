import type { SessionUser } from "@khanhduy-portfolio/util/api";
import { product } from "@khanhduy-portfolio/util/product";
import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router";
import { Feedback } from "~/components/feedback.tsx";
import { Button } from "~/components/ui/button.tsx";
import { Card, CardDescription, CardTitle } from "~/components/ui/card.tsx";
import { fetchSession, startCheckout } from "~/lib/api.ts";
import { authClient } from "~/lib/auth-client.ts";
import { pageMeta } from "~/lib/seo.ts";
import { identifyUser, resetUser } from "~/lib/telemetry.ts";
import { usePublicConfig } from "~/lib/use-public-config.ts";

export const meta = () =>
  pageMeta({
    title: "Account",
    description: `Your ${product.name} account and plan.`,
    path: "/account",
    noindex: true,
  });

/** The session lives on the API (cookie on the parent domain), so the page loads it in the browser. */
export default function Account() {
  const { apiUrl } = usePublicConfig();
  const navigate = useNavigate();
  const [user, setUser] = useState<SessionUser | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetchSession(apiUrl).then((session) => {
      if (cancelled) return;
      setUser(session?.user ?? null);
      // Identity rule: the server's user id links this browser's anonymous history to the person.
      if (session?.user) identifyUser(session.user.id);
    });
    return () => {
      cancelled = true;
    };
  }, [apiUrl]);

  async function upgrade() {
    setBusy(true);
    const url = await startCheckout(apiUrl, { plan: "pro" });
    if (url) window.location.assign(url);
    else setBusy(false);
  }

  async function signOut() {
    await authClient(apiUrl).signOut();
    resetUser();
    await navigate("/");
  }

  if (user === undefined) return <p className="text-muted-foreground">Loading...</p>;
  if (user === null) {
    return (
      <div className="flex flex-col items-start gap-4">
        <h1 className="text-2xl font-semibold">You are signed out</h1>
        <Button asChild>
          <Link to="/sign-in">Sign in</Link>
        </Button>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-8">
      <h1 className="text-2xl font-semibold">Account</h1>
      <Card className="max-w-md">
        <CardTitle>{user.email}</CardTitle>
        <CardDescription>Plan: {user.plan === "pro" ? "Pro" : "Free"}</CardDescription>
        <div className="flex gap-2">
          {user.plan === "free" ? (
            <Button onClick={upgrade} disabled={busy}>
              {busy ? "Opening checkout..." : "Upgrade to Pro"}
            </Button>
          ) : null}
          <Button variant="outline" onClick={signOut}>
            Sign out
          </Button>
        </div>
      </Card>
      <Feedback />
    </div>
  );
}
