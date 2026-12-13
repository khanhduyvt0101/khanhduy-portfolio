import { product } from "@khanhduy-portfolio/util/product";
import { type FormEvent, useState } from "react";
import { Button } from "~/components/ui/button.tsx";
import { Input } from "~/components/ui/input.tsx";
import { Label } from "~/components/ui/label.tsx";
import { authClient } from "~/lib/auth-client.ts";
import { pageMeta } from "~/lib/seo.ts";
import { track } from "~/lib/telemetry.ts";
import { usePublicConfig } from "~/lib/use-public-config.ts";

export const meta = () =>
  pageMeta({
    title: "Sign in",
    description: `Sign in to ${product.name} with a link sent to your email.`,
    path: "/sign-in",
    noindex: true,
  });

type Status = "idle" | "sending" | "sent" | "error";

export default function SignIn() {
  const { apiUrl } = usePublicConfig();
  const [email, setEmail] = useState("");
  const [status, setStatus] = useState<Status>("idle");

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setStatus("sending");
    const result = await authClient(apiUrl).signIn.magicLink({
      email,
      callbackURL: `${window.location.origin}/account`,
    });
    setStatus(result.error ? "error" : "sent");
    track(result.error ? "sign_in_link_failed" : "sign_in_link_requested");
  }

  if (status === "sent") {
    return (
      <div className="flex max-w-sm flex-col gap-2">
        <h1 className="text-2xl font-semibold">Check your email</h1>
        <p role="status" className="text-muted-foreground">
          We sent a sign-in link to {email}. It expires in 15 minutes.
        </p>
      </div>
    );
  }
  return (
    <form onSubmit={onSubmit} className="flex max-w-sm flex-col gap-4">
      <h1 className="text-2xl font-semibold">Sign in</h1>
      <div className="flex flex-col gap-2">
        <Label htmlFor="email">Email</Label>
        <Input
          id="email"
          name="email"
          type="email"
          autoComplete="email"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </div>
      <Button type="submit" disabled={status === "sending"}>
        {status === "sending" ? "Sending..." : "Email me a sign-in link"}
      </Button>
      {status === "error" ? (
        <p role="alert" className="text-sm text-destructive">
          Could not send the link. Please try again.
        </p>
      ) : null}
    </form>
  );
}
