// Shared rate policies with a bounded in-process fallback.
/** Request budgets per client. */
export const BUCKETS = {
  write: { limit: 60, periodS: 60 },
  costly: { limit: 10, periodS: 60 },
  public: { limit: 300, periodS: 60 },
} as const;
/** Named request class. */
export type Bucket = keyof typeof BUCKETS;
/** Edge rate limiter interface. */
export interface RateLimitBinding {
  limit(o: { key: string }): Promise<{ success: boolean }>;
}
type Options = { maxKeys?: number; now?: () => number; bucket?: Bucket };

/** Fixed windows starting at first use, with FIFO eviction. */
export function memoryLimiter({ maxKeys = 10_000, now = Date.now, bucket = "write" }: Options = {}): RateLimitBinding {
  if (!Number.isSafeInteger(maxKeys) || maxKeys < 1) throw new Error("invalid capacity");
  const windows = new Map<string, { end: number; count: number }>();
  const policy = BUCKETS[bucket];
  return {
    async limit({ key }) {
      const time = now();
      let entry = windows.get(key);
      if (!entry || time >= entry.end) {
        windows.delete(key);
        if (windows.size >= maxKeys) windows.delete(windows.keys().next().value as string);
        entry = { end: time + policy.periodS * 1000, count: 0 };
        windows.set(key, entry);
      }
      return { success: ++entry.count <= policy.limit };
    },
  };
}

/** Independent counters for all three request classes. */
export function memoryLimiters(opts?: Omit<Options, "bucket">): Record<Bucket, RateLimitBinding> {
  const make = (bucket: Bucket) => memoryLimiter({ ...opts, bucket });
  return { write: make("write"), costly: make("costly"), public: make("public") };
}

/** Allow absent optional bindings, refuse backend failures. */
export async function limit(binding: RateLimitBinding | undefined, key: string, opts?: { required?: boolean }) {
  if (!binding) return !opts?.required;
  try {
    return (await binding.limit({ key })).success === true;
  } catch {
    return false;
  }
}

/** Read only the header overwritten by the trusted proxy. IPv6 requests share a budget per /64. */
export function clientKey(request: Request, trustedHeader = "cf-connecting-ip") {
  const ip = request.headers.get(trustedHeader);
  if (!ip) return "unknown";
  if (!ip.includes(":")) return ip;
  // Let the platform validate and canonicalize the literal without depending on Node APIs in Workers.
  if (!/^[\da-f:.]+$/i.test(ip)) return "unknown";
  const url = URL.parse(`http://[${ip}]/`);
  if (!url) return "unknown";
  const [head, tail] = url.hostname.slice(1, -1).split("::");
  const leading = head ? head.split(":") : [];
  const trailing = tail ? tail.split(":") : [];
  const parts =
    tail === undefined ? leading : [...leading, ...Array(8 - leading.length - trailing.length).fill("0"), ...trailing];
  if (parts.slice(0, 6).join(":") === "0:0:0:0:0:ffff") {
    return parts
      .slice(6)
      .flatMap((word: string) => {
        const n = Number.parseInt(word, 16);
        return [n >> 8, n & 255];
      })
      .join(".");
  }
  return `${parts.slice(0, 4).join(":")}::/64`;
}
