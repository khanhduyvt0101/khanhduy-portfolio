/**
 * Ready readers for a feature job's `requests` (`src/requests.ts`): each prints `{"items": [{id, at, title, text}]}`.
 *
 *   bun kit/core/autopilot/scripts/requests.ts discord --guild <id> --forum <channel id>=<name> [--forum ...]
 *       [--channel <id>=<name> ...] [--days 30] --token-command '<command that prints the bot token>'
 *     Forum threads with a member's message in the window (one item per thread; a new message of a member makes it a
 *     new item), and text channels (one item per day, split every ten messages). Bot messages are the answers.
 *
 *   <any CLI that prints JSON> | bun kit/core/autopilot/scripts/requests.ts json --items <path> --id <field>
 *       --text <field>[,<field>] [--title <field>] [--at <field>] [--only <field>=<value>[,<value>]] [--days 30]
 *     The list at `path` (dots; `.` = the document itself), e.g. store reviews or a server's own issue list. A document
 *     without that list is an error, never an empty one.
 *
 * Exit 0 = read (also with no items), 1 = not read, 2 = usage. Errors never quote what a user wrote.
 */
import { parseArgs } from "node:util";

export type Item = { id: string; at: string; title: string; text: string[] };
type Get = (path: string) => Promise<unknown>;
const DAY_MS = 86_400_000;
/** Messages of a text channel in one item; `MAX_LINES` of `src/requests.ts` shows them all. */
const PART = 10;
const DISCORD_EPOCH_MS = 1_420_070_400_000;

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const sentMs = (snowflake: string) => Number(BigInt(snowflake) >> 22n) + DISCORD_EPOCH_MS;

type Message = { id: string; content?: string; author: { bot?: boolean }; attachments?: unknown[] };
type Thread = {
  id: string;
  name?: string;
  parent_id?: string;
  last_message_id?: string | null;
  thread_metadata?: { archive_timestamp: string };
};

function lines(messages: Message[]): string[] {
  return messages.map((m) => {
    const files = m.attachments?.length ? ` [${m.attachments.length} attachment(s), not shown]` : "";
    return `${m.author.bot ? "bot" : "member"}, ${day(sentMs(m.id))}: ${m.content ?? ""}${files}`;
  });
}

const byAge = (a: Message, b: Message) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1);

export async function discordItems(
  o: { guild: string; forums: Map<string, string>; channels: Map<string, string>; days: number },
  get: Get,
  now = Date.now(),
): Promise<Item[]> {
  const since = now - o.days * DAY_MS;
  const threads: Thread[] = [];
  if (o.forums.size) {
    const active = (await get(`/guilds/${o.guild}/threads/active`)) as { threads: Thread[] };
    threads.push(...active.threads.filter((t) => o.forums.has(t.parent_id ?? "")));
    for (const forum of o.forums.keys()) {
      let before = "";
      for (;;) {
        // newest archived first
        const page = (await get(`/channels/${forum}/threads/archived/public?limit=100${before}`)) as {
          threads: Thread[];
          has_more?: boolean;
        };
        threads.push(...page.threads);
        const oldest = page.threads.at(-1)?.thread_metadata?.archive_timestamp;
        if (!page.has_more || !oldest || Date.parse(oldest) < since) break;
        before = `&before=${encodeURIComponent(oldest)}`;
      }
    }
  }
  const items: Item[] = [];
  for (const t of new Map(threads.map((x) => [x.id, x])).values()) {
    if (sentMs(t.last_message_id || t.id) < since) continue;
    const messages = ((await get(`/channels/${t.id}/messages?limit=100`)) as Message[]).sort(byAge);
    const last = messages.filter((m) => !m.author.bot).at(-1);
    if (!last || sentMs(last.id) < since) continue;
    items.push({
      id: `${t.id}:${last.id}`,
      at: day(sentMs(t.id)),
      title: `${o.forums.get(t.parent_id ?? "") ?? "forum"}: ${t.name ?? ""}`,
      text: lines(messages),
    });
  }
  for (const [channel, name] of o.channels) {
    const recent: Message[] = [];
    for (let before = ""; ; ) {
      const page = (await get(`/channels/${channel}/messages?limit=100${before}`)) as Message[];
      recent.push(...page.filter((m) => sentMs(m.id) >= since));
      const oldest = [...page].sort(byAge)[0];
      if (page.length < 100 || !oldest || sentMs(oldest.id) < since) break;
      before = `&before=${oldest.id}`;
    }
    // one item per day and at most PART messages, so a session reads every line it settles
    for (const [at, all] of Map.groupBy(recent.sort(byAge), (m) => day(sentMs(m.id))))
      for (let n = 0; n < all.length; n += PART) {
        const part = all.slice(n, n + PART);
        const last = part.filter((m) => !m.author.bot).at(-1);
        if (last) items.push({ id: `${channel}:${last.id}`, at, title: name, text: lines(part) });
      }
  }
  return items;
}

function discordGet(token: string): Get {
  const get = async (path: string, retry = true): Promise<unknown> => {
    const r = await fetch(`https://discord.com/api/v10${path}`, {
      headers: { authorization: `Bot ${token}`, "user-agent": "DiscordBot (https://github.com, 1)" },
      signal: AbortSignal.timeout(20_000),
    });
    if (r.status === 429 && retry) {
      await Bun.sleep(5000);
      return get(path, false);
    }
    if (!r.ok) throw new Error(`Discord answered HTTP ${r.status}`);
    return await r.json();
  };
  return (path) => get(path);
}

export function jsonItems(
  doc: unknown,
  o: {
    items: string;
    id: string;
    text: string[];
    title?: string;
    at?: string;
    only?: [string, string[]];
    days: number;
  },
  now = Date.now(),
): Item[] {
  const at = (v: unknown, path: string) =>
    path === "." ? v : path.split(".").reduce<unknown>((x, k) => (x as Record<string, unknown> | null)?.[k], v);
  const list = at(doc, o.items);
  if (!Array.isArray(list)) throw new Error(`no list at ${o.items}`);
  const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
  return list.flatMap((row): Item[] => {
    const id = str(at(row, o.id));
    if (!id) throw new Error(`an item without ${o.id}`);
    if (o.only && !o.only[1].includes(str(at(row, o.only[0])))) return [];
    const raw = o.at ? at(row, o.at) : undefined;
    const ms = typeof raw === "number" ? raw : Date.parse(str(raw));
    if (o.at && !Number.isFinite(ms)) throw new Error(`an item without a date in ${o.at}`);
    if (o.at && ms < now - o.days * DAY_MS) return [];
    return [
      {
        id,
        at: o.at ? day(ms) : "",
        title: o.title ? str(at(row, o.title)) : "",
        text: o.text.map((f) => str(at(row, f))).filter(Boolean),
      },
    ];
  });
}

const named = (list: string[] = []) =>
  new Map(
    list.map((x) => {
      const m = /^(\d{5,25})=(.{1,60})$/.exec(x);
      if (!m) throw new Usage(`${x} is not <channel id>=<name>`);
      return [m[1] as string, m[2] as string];
    }),
  );

class Usage extends Error {}

async function main(argv: string[]): Promise<Item[]> {
  const [reader, ...args] = argv;
  const need = (v: string | undefined, flag: string): string => {
    if (!v?.trim()) throw new Usage(`${flag} is missing`);
    return v;
  };
  const days = (v: string | undefined) => {
    const n = Number(v ?? 30);
    if (!Number.isInteger(n) || n < 1 || n > 365) throw new Usage("--days is 1-365");
    return n;
  };
  const text = { type: "string" as const };
  if (reader === "discord") {
    const { values: v } = parseArgs({
      args,
      options: {
        guild: text,
        forum: { type: "string", multiple: true },
        channel: { type: "string", multiple: true },
        days: text,
        "token-command": text,
      },
    });
    const [forums, channels] = [named(v.forum), named(v.channel)];
    if (!forums.size && !channels.size) throw new Usage("name at least one --forum or --channel");
    const o = { guild: need(v.guild, "--guild"), forums, channels, days: days(v.days) };
    const p = Bun.spawn(["bash", "-c", need(v["token-command"], "--token-command")], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const token = (await new Response(p.stdout).text()).trim();
    if ((await p.exited) !== 0 || !token) throw new Error("the token command gave no token");
    return await discordItems(o, discordGet(token));
  }
  if (reader === "json") {
    const { values: v } = parseArgs({
      args,
      options: { items: text, id: text, text, title: text, at: text, only: text, days: text },
    });
    const only = v.only ? /^([^=]+)=(.+)$/.exec(v.only) : null;
    if (v.only && !only) throw new Usage("--only is <field>=<value>[,<value>]");
    const o = {
      items: need(v.items, "--items"),
      id: need(v.id, "--id"),
      text: need(v.text, "--text").split(","),
      days: days(v.days),
      ...(v.title ? { title: v.title } : {}),
      ...(v.at ? { at: v.at } : {}),
      ...(only ? { only: [only[1] as string, (only[2] as string).split(",")] as [string, string[]] } : {}),
    };
    let doc: unknown;
    try {
      doc = JSON.parse(await Bun.stdin.text());
    } catch {
      throw new Error("stdin is not JSON");
    }
    return jsonItems(doc, o);
  }
  throw new Usage("usage: requests.ts discord|json ... (see the head of this file)");
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify({ items: await main(process.argv.slice(2)) }));
  } catch (e) {
    const usage = e instanceof Usage || (e as { code?: string }).code?.startsWith("ERR_PARSE_ARGS");
    // our own wording only: another error could quote what it read
    console.error(`requests: ${e instanceof Error && (usage || e.constructor === Error) ? e.message : "error"}`);
    process.exit(usage ? 2 : 1);
  }
}
