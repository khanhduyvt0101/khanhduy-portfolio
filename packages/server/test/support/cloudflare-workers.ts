/**
 * Test stand-in for the `cloudflare:workers` module (vitest runs in Node, not the Workers runtime): a mutable `env`
 * that setup.ts resets before every test.
 */
export const env: Record<string, unknown> = {};
