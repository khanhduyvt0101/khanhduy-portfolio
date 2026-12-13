/**
 * Any unknown path: a real 404 status. The loader throws, so the root error boundary renders the glass 404 page; a UI
 * route (it has a component) is needed for that, a loader-only route would send the bare response.
 */
export function loader() {
  throw new Response("Not Found", { status: 404, headers: { "cache-control": "no-store" } });
}

export default function NotFound() {
  return null;
}
