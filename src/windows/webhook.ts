import { createHash, timingSafeEqual } from "node:crypto";
import type { Scheduler } from "./scheduler";

const digest = (value: string) => createHash("sha256").update(value).digest();

export function serveWebhook(scheduler: Scheduler, token: string, port: number) {
  if (!/^[A-Za-z0-9_-]{32,}$/.test(token)) throw new Error("Invalid webhook token");
  const expected = digest(`Bearer ${token}`);
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    maxRequestBodySize: 1024,
    fetch(request) {
      const route = /^\/webhook(?:\/([A-Za-z0-9_-]{1,64}))?$/.exec(new URL(request.url).pathname);
      if (!route) return new Response(null, { status: 404 });
      if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });
      if (!timingSafeEqual(expected, digest(request.headers.get("authorization") ?? ""))) {
        return new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
      }
      const id = route[1];
      if (id && !scheduler.hasProvider(id)) return new Response(null, { status: 404 });
      void scheduler.check(id);
      return new Response(null, { status: 202 });
    },
  });
}
