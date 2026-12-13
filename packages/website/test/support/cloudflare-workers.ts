/** Test stand-in for `cloudflare:workers`: loaders read `env`; tests set the values they need. */
export const env: Record<string, string | undefined> = { APP_ENV: "production", APP_RELEASE: "test" };
