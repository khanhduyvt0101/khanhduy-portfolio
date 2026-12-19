/**
 * Post-release critical-flow smoke (release-contract.md rule 9): the 1-3 user flows a product cannot lose (sign-in,
 * sign-up, checkout start), declared in kit.config `release.smoke` and driven in a real headless Chrome after every
 * release that put something live. A flow that fails twice (fresh browser each time) runs `release.rollback` at once:
 * HTTP health alone never proved that a user can still sign in.
 *
 *   release: {
 *     rollback: "<puts the previous version back>",      // every tier, once smoke is declared
 *     smoke: {
 *       hosts: { app: "https://app.acme.example" },        // {app} in steps
 *       staging: { app: "https://staging.app.acme.example" }, // `kit release smoke --staging` (before production)
 *       flows: [{ id: "sign-in", steps: [
 *         { goto: "{app}/sign-in" },
 *         { fill: "input[name=email]", value: "$SMOKE_EMAIL" },  // $VAR = the release env (test account secret)
 *         { fill: "input[name=password]", value: "$SMOKE_PASSWORD" },
 *         { click: "text=Sign in" },                           // CSS selector or text=<button/link text>
 *         { url: "/dashboard" },                               // regex over location.href
 *         { text: "Sign out" },                                // visible text on the page
 *       ], cleanup: [ ... ] }],                                // always runs after the flow (delete a sign-up user)
 *     },
 *   }
 *
 * `{run}` in a value is a unique id per run (sign-up addresses). A flow whose `$VAR` is missing is `skipped`, never a
 * rollback (a missing secret is the machine's problem, not the release's). With `KIT_SMOKE_KEY` in the env, the
 * product's own Turnstile widget code runs as usual and its callback receives a signed smoke token, which
 * `verifyTurnstile` (core/security, `smokeKey`) accepts through the real siteverify call: the bot check itself is the
 * only part a headless browser on a server cannot pass.
 */
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Step =
  | { goto: string }
  | { fill: string; value: string }
  | { click: string }
  | { url: string }
  | { text: string }
  | { eval: string };

export interface Flow {
  id: string;
  steps: Step[];
  /** Always run after the steps (pass or fail): sign out, delete the sign-up account. */
  cleanup?: Step[];
  /** Per-step wait, ms (default 20000). */
  timeoutMs?: number;
}

export interface SmokeConfig {
  hosts?: Record<string, string>;
  staging?: Record<string, string>;
  flows?: Flow[];
}

export interface FlowResult {
  id: string;
  state: "passed" | "failed" | "skipped";
  why: string;
  seconds: number;
  /** Failure evidence: screenshot path and the page's console errors. */
  screenshot?: string;
  errors?: string[];
}

export interface SmokeReport {
  ok: boolean;
  ran: boolean;
  flows: FlowResult[];
  why: string;
}

const STEP_KEYS = ["goto", "fill", "click", "url", "text", "eval"] as const;

/** Plan errors of a `release.smoke` block (pure): at most 3 flows, known steps, a rollback to run on failure. */
export function smokeErrors(smoke: SmokeConfig | undefined, rollback: string | undefined): string[] {
  if (!smoke) return [];
  const out: string[] = [];
  const flows = smoke.flows ?? [];
  if (!flows.length) out.push("release.smoke declares no flows");
  if (flows.length > 3) out.push(`release.smoke has ${flows.length} flows: 1-3 critical flows (release time)`);
  if (!rollback?.trim())
    out.push("release.smoke needs release.rollback: a failing flow puts the previous version back");
  const ids = new Set<string>();
  for (const f of flows) {
    if (!f.id || ids.has(f.id)) out.push(`release.smoke flow ids must be unique and set (${f.id || "empty"})`);
    ids.add(f.id);
    if (!f.steps?.length) out.push(`release.smoke flow ${f.id}: no steps`);
    for (const s of [...(f.steps ?? []), ...(f.cleanup ?? [])]) {
      const keys = Object.keys(s).filter((k) => (STEP_KEYS as readonly string[]).includes(k));
      if (keys.length !== 1)
        out.push(
          `release.smoke flow ${f.id}: step ${JSON.stringify(s).slice(0, 80)} is not one of ${STEP_KEYS.join(", ")}`,
        );
    }
    const hostRefs = JSON.stringify(f).match(/\{([a-z][a-z0-9_-]*)\}/gi) ?? [];
    for (const ref of hostRefs) {
      const name = ref.slice(1, -1);
      if (name !== "run" && !smoke.hosts?.[name])
        out.push(`release.smoke flow ${f.id}: ${ref} is not in release.smoke.hosts`);
    }
  }
  return out;
}

/** `$VAR`, `{host}` and `{run}` resolved; the names of missing env vars in `missing`. */
export function resolveValue(
  text: string,
  hosts: Record<string, string>,
  env: Record<string, string | undefined>,
  run: string,
  missing: Set<string>,
): string {
  return text
    .replace(/\{([a-z][a-z0-9_-]*)\}/gi, (m, name: string) => (name === "run" ? run : (hosts[name] ?? m)))
    .replace(/\$([A-Z][A-Z0-9_]*)/g, (_m, name: string) => {
      const v = env[name];
      if (v === undefined || v === "") missing.add(name);
      return v ?? "";
    });
}

/** A smoke token for `verifyTurnstile({ smokeKey })`: `kit-smoke.<expiry ms>.<hex HMAC-SHA256(key, "kit-smoke.<expiry>")>`. */
export function smokeToken(key: string, now = Date.now(), ttlMs = 10 * 60_000): string {
  const exp = String(now + ttlMs);
  return `kit-smoke.${exp}.${createHmac("sha256", key).update(`kit-smoke.${exp}`).digest("hex")}`;
}

/**
 * Turnstile shim installed before any page script: the real api.js still loads and the product's own render call
 * runs (a widget that never renders still fails the flow), then its callback gets the smoke token.
 */
export function turnstileShim(token: string): string {
  return `(() => {
  const T = ${JSON.stringify(token)};
  const solved = new Map();
  const fill = () => document.querySelectorAll('input[name="cf-turnstile-response"]').forEach((i) => { i.value = T; });
  const wrap = (t) => {
    if (!t || typeof t !== "object" || t.__kitSmoke) return t;
    const render = t.render && t.render.bind(t);
    if (!render) return t;
    t.render = (el, o) => {
      // the real widget still renders; its own verdict (a server browser fails the bot check) is not passed on
      const quiet = () => {};
      const id = render(el, Object.assign({}, o, { callback: quiet, "error-callback": quiet, "expired-callback": quiet, "timeout-callback": quiet }));
      const give = () => { fill(); try { o && typeof o.callback === "function" && o.callback(T); } catch (e) {} };
      solved.set(id, give);
      setTimeout(give, 300);
      return id;
    };
    t.getResponse = () => T;
    // a form that resets the widget after a refused submit gets a fresh token again, as from a solved challenge
    const reset = t.reset && t.reset.bind(t);
    if (reset) t.reset = (id) => { const r = reset(id); const give = solved.get(id); if (give) setTimeout(give, 300); return r; };
    t.__kitSmoke = true;
    return t;
  };
  // never define window.turnstile up front (api.js then thinks it is loaded twice and stops): wrap it in the capture
  // phase of the script's load event, before the product's own load listener calls render
  const check = () => { if (window.turnstile && !window.turnstile.__kitSmoke) { try { wrap(window.turnstile); } catch (e) {} } };
  // (a load event of an element never reaches window: capture it on the document)
  document.addEventListener("load", check, true);
  const poll = setInterval(check, 50);
  setTimeout(() => clearInterval(poll), 60000);
})();`;
}

/** A Chrome/Chromium for headless runs: CHROME_PATH, then the usual names on PATH. */
export function findChrome(env: Record<string, string | undefined> = process.env): string | null {
  const names = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "chrome"];
  for (const c of [env.CHROME_PATH, ...names.map((n) => Bun.which(n))]) if (c && existsSync(c)) return c;
  return null;
}

/** Minimal DevTools client over one page target. */
class Page {
  private id = 0;
  private waiting = new Map<number, (v: { result?: unknown; error?: { message: string } }) => void>();
  errors: string[] = [];
  constructor(private ws: WebSocket) {
    ws.addEventListener("message", (m) => {
      const d = JSON.parse(String(m.data));
      if (d.id && this.waiting.has(d.id)) {
        this.waiting.get(d.id)?.(d);
        this.waiting.delete(d.id);
      } else if (d.method === "Runtime.exceptionThrown")
        this.errors.push(
          String(d.params?.exceptionDetails?.exception?.description ?? d.params?.exceptionDetails?.text).slice(0, 300),
        );
      else if (d.method === "Runtime.consoleAPICalled" && d.params?.type === "error")
        this.errors.push(
          (d.params.args ?? [])
            .map((a: { value?: unknown; description?: string }) => String(a.value ?? a.description ?? ""))
            .join(" ")
            .slice(0, 300),
        );
    });
  }
  send(method: string, params: Record<string, unknown> = {}, ms = 15_000): Promise<Record<string, unknown>> {
    const id = ++this.id;
    return new Promise((ok, no) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        no(new Error(`${method}: no answer in ${ms} ms`));
      }, ms);
      this.waiting.set(id, (d) => {
        clearTimeout(timer);
        if (d.error) no(new Error(`${method}: ${d.error.message}`));
        else ok((d.result ?? {}) as Record<string, unknown>);
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval<T>(expression: string): Promise<T> {
    const r = (await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string };
    };
    if (r.exceptionDetails) throw new Error(`page script failed: ${r.exceptionDetails.text ?? "exception"}`);
    return r.result?.value as T;
  }
}

/** JS that finds the element of a selector (`text=<label>` = a button, link or labelled control with that text). */
const finder = (sel: string) =>
  sel.startsWith("text=")
    ? `(() => { const t = ${JSON.stringify(sel.slice(5).trim().toLowerCase())};
        const all = [...document.querySelectorAll('button,a,[role=button],input[type=submit],label')];
        return all.find((e) => e.offsetParent !== null && (e.innerText || e.value || e.getAttribute('aria-label') || '').trim().toLowerCase() === t)
          || all.find((e) => e.offsetParent !== null && (e.innerText || e.value || '').trim().toLowerCase().includes(t)) || null; })()`
    : `document.querySelector(${JSON.stringify(sel)})`;

async function until<T>(what: string, ms: number, probe: () => Promise<T | null | undefined | false>): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown = null;
  for (;;) {
    try {
      const v = await probe();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    if (Date.now() >= end)
      throw new Error(
        `timed out after ${ms / 1000} s waiting for ${what}${last ? ` (${String(last).slice(0, 120)})` : ""}`,
      );
    await Bun.sleep(200);
  }
}

async function step(page: Page, s: Step, val: (t: string) => string, ms: number): Promise<void> {
  if ("goto" in s) {
    await page.send("Page.navigate", { url: val(s.goto) }, ms);
    await until(`${s.goto} to load`, ms, () => page.eval<boolean>("document.readyState === 'complete'"));
    return;
  }
  if ("fill" in s) {
    const sel = s.fill;
    await until(`${sel} to be editable`, ms, () =>
      page.eval<boolean>(`(() => { const e = ${finder(sel)}; if (!e || e.disabled || e.offsetParent === null) return false;
        e.focus(); const set = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value')?.set; set ? set.call(e, '') : (e.value = '');
        e.dispatchEvent(new Event('input', { bubbles: true })); return document.activeElement === e; })()`),
    );
    await page.send("Input.insertText", { text: val(s.value) });
    return;
  }
  if ("click" in s) {
    const sel = s.click;
    const at = await until(`${sel} to be clickable`, ms, () =>
      page.eval<{ x: number; y: number } | null>(`(() => { const e = ${finder(sel)};
        if (!e || e.disabled || e.getAttribute('aria-disabled') === 'true' || e.offsetParent === null) return null;
        e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`),
    );
    for (const type of ["mousePressed", "mouseReleased"])
      await page.send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, button: "left", clickCount: 1 });
    return;
  }
  if ("url" in s) {
    const re = new RegExp(val(s.url));
    await until(`the address to match ${s.url}`, ms, async () => re.test(await page.eval<string>("location.href")));
    return;
  }
  if ("text" in s) {
    const t = val(s.text);
    await until(`text "${t}"`, ms, () =>
      page.eval<boolean>(`(document.body?.innerText || '').includes(${JSON.stringify(t)})`),
    );
    return;
  }
  await until(`eval ${s.eval.slice(0, 60)}`, ms, () => page.eval<boolean>(`Boolean(${val(s.eval)})`));
}

const describe = (s: Step) => {
  const [k, v] = Object.entries(s)[0] ?? ["?", ""];
  return k === "fill" ? `fill ${v}` : `${k} ${String(v).slice(0, 80)}`;
};

/** One flow in a fresh headless Chrome profile; the profile is removed whatever happens. */
export async function runFlow(
  flow: Flow,
  o: { hosts: Record<string, string>; env: Record<string, string | undefined>; chrome: string; evidenceDir?: string },
): Promise<FlowResult> {
  const t0 = performance.now();
  const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const missing = new Set<string>();
  const val = (t: string) => resolveValue(t, o.hosts, o.env, runId, missing);
  // every value resolved up front: a missing secret skips the flow before a browser starts
  for (const s of [...flow.steps, ...(flow.cleanup ?? [])]) for (const v of Object.values(s)) val(String(v));
  const secs = () => Math.round((performance.now() - t0) / 100) / 10;
  if (missing.size)
    return { id: flow.id, state: "skipped", why: `missing env ${[...missing].join(", ")}`, seconds: secs() };
  const ms = flow.timeoutMs ?? 20_000;
  const profile = mkdtempSync(join(tmpdir(), "kit-smoke-"));
  const chrome = spawn(
    o.chrome,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--disable-gpu",
      `--user-data-dir=${profile}`,
      "--remote-debugging-port=0",
      "--window-size=1280,900",
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"], detached: true },
  );
  let page: Page | null = null;
  let socket: WebSocket | null = null;
  let current = "start";
  try {
    const ws = await new Promise<string>((ok, no) => {
      let buf = "";
      const timer = setTimeout(() => no(new Error("Chrome did not start in 20 s")), 20_000);
      chrome.stderr?.on("data", (d: Buffer) => {
        buf += d.toString();
        const m = buf.match(/ws:\/\/[^\s]+/);
        if (m) {
          clearTimeout(timer);
          ok(m[0]);
        }
      });
      chrome.on("exit", (c) => no(new Error(`Chrome exited ${c}`)));
    });
    const port = new URL(ws).port;
    const target = (await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" })).json()) as {
      webSocketDebuggerUrl: string;
    };
    socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((ok, no) => {
      socket?.addEventListener("open", ok);
      socket?.addEventListener("error", no);
    });
    page = new Page(socket);
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    const key = o.env.KIT_SMOKE_KEY?.trim();
    if (key) await page.send("Page.addScriptToEvaluateOnNewDocument", { source: turnstileShim(smokeToken(key)) });
    let failure = "";
    for (const s of flow.steps) {
      current = describe(s);
      try {
        await step(page, s, val, ms);
      } catch (e) {
        failure = `${current}: ${e instanceof Error ? e.message : String(e)}`;
        break;
      }
    }
    let shot: string | undefined;
    if (failure && o.evidenceDir) {
      try {
        const png = (await page.send("Page.captureScreenshot", { format: "png" })) as { data?: string };
        mkdirSync(o.evidenceDir, { recursive: true });
        shot = join(o.evidenceDir, `${flow.id}-${runId}.png`);
        writeFileSync(shot, Buffer.from(png.data ?? "", "base64"));
      } catch {}
    }
    const at = await page.eval<string>("location.href").catch(() => "");
    for (const s of flow.cleanup ?? [])
      try {
        await step(page, s, val, ms);
      } catch (e) {
        // a failed cleanup never fails the release: it is named for the record
        failure ||= "";
        page.errors.push(`cleanup ${describe(s)}: ${e instanceof Error ? e.message : String(e)}`);
      }
    return failure
      ? {
          id: flow.id,
          state: "failed",
          why: `${failure} (at ${at.split("?")[0]})`,
          seconds: secs(),
          ...(shot ? { screenshot: shot } : {}),
          errors: page.errors.slice(0, 10),
        }
      : {
          id: flow.id,
          state: "passed",
          why: "",
          seconds: secs(),
          ...(page.errors.length ? { errors: page.errors.slice(0, 10) } : {}),
        };
  } catch (e) {
    return {
      id: flow.id,
      state: "failed",
      why: `${current}: ${e instanceof Error ? e.message : String(e)}`,
      seconds: secs(),
    };
  } finally {
    try {
      socket?.close();
    } catch {}
    try {
      if (chrome.pid) process.kill(-chrome.pid, "SIGKILL");
    } catch {}
    rmSync(profile, { recursive: true, force: true });
  }
}

/**
 * Every declared flow; a failed flow runs once more in a fresh browser before it counts (one network blip never rolls
 * production back). `ran` is false when nothing was checked (no flows, no Chrome, all skipped).
 */
export async function runSmoke(
  smoke: SmokeConfig | undefined,
  o: {
    env: Record<string, string | undefined>;
    staging?: boolean;
    only?: string;
    evidenceDir?: string;
    chrome?: string | null;
  },
): Promise<SmokeReport> {
  const flows = (smoke?.flows ?? []).filter((f) => !o.only || f.id === o.only);
  if (!flows.length) return { ok: true, ran: false, flows: [], why: "no smoke flows declared" };
  const hosts = { ...(smoke?.hosts ?? {}), ...(o.staging ? (smoke?.staging ?? {}) : {}) };
  if (o.staging && !Object.keys(smoke?.staging ?? {}).length)
    return { ok: true, ran: false, flows: [], why: "no release.smoke.staging hosts" };
  const chrome = o.chrome === undefined ? findChrome(o.env) : o.chrome;
  if (!chrome) return { ok: true, ran: false, flows: [], why: "no Chrome/Chromium on this machine (CHROME_PATH)" };
  const results: FlowResult[] = [];
  for (const flow of flows) {
    let r = await runFlow(flow, {
      hosts,
      env: o.env,
      chrome,
      ...(o.evidenceDir ? { evidenceDir: o.evidenceDir } : {}),
    });
    if (r.state === "failed") {
      const again = await runFlow(flow, {
        hosts,
        env: o.env,
        chrome,
        ...(o.evidenceDir ? { evidenceDir: o.evidenceDir } : {}),
      });
      r = again.state === "passed" ? { ...again, why: `passed on the second try (first: ${r.why})` } : again;
    }
    results.push(r);
  }
  const failed = results.filter((r) => r.state === "failed");
  const ran = results.some((r) => r.state !== "skipped");
  const skipped = results.filter((r) => r.state === "skipped");
  return {
    ok: !failed.length,
    ran,
    flows: results,
    why: failed.length
      ? failed.map((r) => `${r.id}: ${r.why}`).join("; ")
      : skipped.length
        ? `skipped ${skipped.map((r) => `${r.id} (${r.why})`).join(", ")}`
        : "",
  };
}

/** One line per flow for logs and the release record. */
export function smokeLines(r: SmokeReport): string[] {
  return r.flows.map(
    (f) =>
      `smoke ${f.id}: ${f.state} ${f.seconds}s${f.why ? ` - ${f.why}` : ""}${f.screenshot ? ` [${f.screenshot}]` : ""}`,
  );
}

/** The release block's smoke part (kit.config `release`). */
export interface SmokeRelease {
  smoke?: SmokeConfig;
  rollback?: string;
}

export interface SmokeOutcome {
  /** Smoke ran and failed: the release was rolled back (`restored`) or the rollback itself failed (`rollbackFailed`). */
  failed: boolean;
  restored: boolean;
  rollbackFailed: boolean;
  why: string;
  report: SmokeReport;
}

/**
 * After a release put something live (both `kit release run` and the runner's own release path): the flows on
 * production; on failure `release.rollback` once (`KIT_SMOKE_FAILED` names the flows; `KIT_ROLLBACK_TARGETS` holds the
 * release's targets with their previous ids when known). `runRollback` returns the rollback's exit code.
 */
export async function smokeAfterRelease(
  rel: SmokeRelease | undefined,
  o: {
    env: Record<string, string | undefined>;
    evidenceDir?: string;
    targets?: unknown[];
    runRollback: (command: string, env: Record<string, string>) => Promise<number | null>;
    log?: (line: string) => void;
    chrome?: string | null;
    /** The flow runner (tests replace it). */
    run?: typeof runSmoke;
  },
): Promise<SmokeOutcome> {
  const report = await (o.run ?? runSmoke)(rel?.smoke, {
    env: o.env,
    ...(o.evidenceDir ? { evidenceDir: o.evidenceDir } : {}),
    ...(o.chrome !== undefined ? { chrome: o.chrome } : {}),
  });
  for (const line of smokeLines(report)) o.log?.(line);
  if (report.ok) return { failed: false, restored: false, rollbackFailed: false, why: report.why, report };
  const rollback = rel?.rollback?.trim() ?? "";
  if (!rollback)
    return {
      failed: true,
      restored: false,
      rollbackFailed: true,
      why: `smoke failed (${report.why}); no release.rollback`,
      report,
    };
  o.log?.(`smoke failed: rolling back (${rollback})`);
  const code = await o.runRollback(rollback, {
    KIT_SMOKE_FAILED: report.flows
      .filter((f) => f.state === "failed")
      .map((f) => f.id)
      .join(","),
    KIT_ROLLBACK_TARGETS: JSON.stringify(o.targets ?? []),
  });
  return code === 0
    ? { failed: true, restored: true, rollbackFailed: false, why: `smoke failed, rolled back: ${report.why}`, report }
    : {
        failed: true,
        restored: false,
        rollbackFailed: true,
        why: `smoke failed (${report.why}) and release.rollback exited ${code}: restore by hand`,
        report,
      };
}
