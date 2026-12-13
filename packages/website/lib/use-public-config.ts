import { useRouteLoaderData } from "react-router";
import type { PublicConfig } from "./public-config.ts";

/** The public config from the root loader. */
export function usePublicConfig(): PublicConfig {
  const data = useRouteLoaderData<PublicConfig>("root");
  if (!data) throw new Error("root loader data is missing");
  return data;
}
