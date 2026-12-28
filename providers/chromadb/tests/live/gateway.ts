/**
 * A gateway in front of the live check's server, since the open-source server checks no credential: it lets a request
 * through that carries the key or the Basic form made for this run, and refuses every other as such gateways do.
 */
import { randomBytes } from "node:crypto";
import type { Server } from "./stack";

export interface Gateway {
  readonly port: number;
  readonly key: string;
  readonly user: string;
  readonly password: string;
  stop(): void;
}

/** A secret of this run alone, which it prints nowhere. */
const secret = (): string => randomBytes(18).toString("base64url");

export function startGateway({ port }: Server): Gateway {
  const [key, user, password] = [secret(), "gate", secret()];
  const basic = `Basic ${btoa(`${user}:${password}`)}`;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      const token = request.headers.get("x-chroma-token");
      if (token !== key && request.headers.get("authorization") !== basic) {
        return token === null
          ? new Response(`<html>401 for ${request.headers.get("authorization")}</html>`, { status: 401 })
          : Response.json({ error: "AuthError", message: `Forbidden for ${token}` }, { status: 403 });
      }
      const body = request.method === "GET" ? undefined : await request.text();
      const answer = await fetch(`http://127.0.0.1:${port}${pathname}${search}`, {
        method: request.method,
        headers: { "content-type": "application/json" },
        ...(body === undefined ? {} : { body }),
      });
      return new Response(await answer.text(), { status: answer.status });
    },
  });
  return { port: server.port as number, key, user, password, stop: () => void server.stop(true) };
}
