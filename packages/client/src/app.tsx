import { apiPaths } from "@khanhduy-portfolio/util/api";
import { ReportWidget } from "@kit/feedback/report/widget";
import { SupportChat } from "@kit/support-chat/react";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { useOrpc } from "./lib/api.ts";
import type { authClient } from "./lib/auth.ts";
import type { AppConfig } from "./lib/config.ts";
import { identifyUser, track } from "./lib/telemetry.ts";
import { NotesPage } from "./pages/notes.tsx";

type Auth = ReturnType<typeof authClient>;

function useMe() {
  const orpc = useOrpc();
  return useQuery(orpc.me.queryOptions());
}

/** Signed out: the magic-link form. Signed in: the notes page and the feedback form. Live chat on both. */
export function App({ config, auth }: { config: AppConfig; auth: Auth }) {
  const me = useMe();
  return (
    <>
      <Screen config={config} auth={auth} me={me} />
      {/* Live chat on every screen (kit/core/support-chat); sign-in keeps the visitor's anonymous conversation. */}
      <SupportChat
        endpoint={`${config.apiUrl}${apiPaths.supportChat}`}
        userId={me.isPending ? undefined : (me.data?.id ?? null)}
      />
    </>
  );
}

function Screen({ config, auth, me }: { config: AppConfig; auth: Auth; me: ReturnType<typeof useMe> }) {
  if (me.isPending) return <p>Loading…</p>;
  if (!me.data) return <SignIn auth={auth} />;
  identifyUser(me.data.id);
  return (
    <main>
      <p>
        Signed in as {me.data.email}{" "}
        <button type="button" onClick={() => auth.signOut().then(() => me.refetch())}>
          Sign out
        </button>
      </p>
      <NotesPage />
      <ReportWidget endpoint={`${config.apiUrl}${apiPaths.feedback}`} release={config.release} />
    </main>
  );
}

function SignIn({ auth }: { auth: Auth }) {
  const [email, setEmail] = useState("");
  const [state, setState] = useState<"idle" | "sent" | "failed">("idle");
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const { error } = await auth.signIn.magicLink({ email, callbackURL: window.location.origin });
    setState(error ? "failed" : "sent");
    track(error ? "sign_in_link_failed" : "sign_in_link_requested", {});
  };
  if (state === "sent") return <p>Check your email for the sign-in link.</p>;
  return (
    <form onSubmit={submit}>
      <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} aria-label="Email" />
      <button type="submit">Email me a sign-in link</button>
      {state === "failed" ? <p role="alert">Could not send the link. Try again.</p> : null}
    </form>
  );
}
