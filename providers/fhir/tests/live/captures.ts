/**
 * Writes the fixtures the package's tests replay: each server's answers to every call Studio makes, as the text the
 * server sent. The calls are those of tests/helpers/every-call.ts, asked through a server of this file that keeps each
 * answer. The ids a server gives are replaced by the records' names, its port by none, and its description is cut to a
 * few kinds, without their prose.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Captured } from "../helpers/captures";
import { everyCall } from "../helpers/every-call";
import { openContext } from "../helpers/served";
import { ask, type Server } from "./stack";

const KINDS = ["Basic", "Encounter", "Observation", "Organization", "Patient", "ValueSet"];

/** A description as the fixtures hold it. */
function cut(text: string): string {
  const description = JSON.parse(text);
  const [server] = description.rest;
  const withoutProse = ({ documentation: _, ...rest }: { documentation?: string }) => rest;
  const resource = server.resource
    .filter(({ type }: { type: string }) => KINDS.includes(type))
    .map(({ type, interaction, searchParam }: Record<string, { documentation?: string }[]>) => ({
      type,
      interaction: interaction?.map(withoutProse),
      searchParam: searchParam?.map(withoutProse),
    }));
  const { resourceType, fhirVersion, software, implementation } = description;
  return JSON.stringify({ resourceType, fhirVersion, software, implementation, rest: [{ mode: "server", resource }] });
}

export async function capture(server: Server, ids: Readonly<Record<string, string>>): Promise<void> {
  const answers: Captured[] = [];
  // The names of the records that stand in the calls, and of the one no server has.
  const names = ["Patient/p1", "Patient/p2", "Patient/p3", "Patient/gone", "Observation/s1"];
  const pairs = [...names, "Patient/nobody"].map((name) => {
    const [, id = ""] = (ids[name] ?? "Patient/00000000-0000-4000-8000-000000000000").split("/");
    return [name.split("/")[1] as string, id] as const;
  });
  const withIds = (text: string) =>
    pairs.reduce((now, [name, id]) => now.replaceAll(new RegExp(`(?<=[/=])${name}(?=[/&]|$)`, "g"), id), text);
  const withNames = (text: string) =>
    pairs
      .reduce((now, [name, id]) => (id.length < 8 ? now : now.replaceAll(id, name)), text)
      .replaceAll(`127.0.0.1:${server.port}`, "fhir.test");

  const recorder = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      const text = await request.text();
      const path = `${pathname.slice(server.basePath.length)}${search}`;
      const prefer = request.headers.get("prefer") ?? undefined;
      const asked = {
        method: request.method,
        type: "application/x-www-form-urlencoded",
        ...(prefer === undefined ? {} : { prefer }),
      };
      const answer = await ask(server, path, text === "" ? asked : { ...asked, body: text });
      const body = await answer.text();
      answers.push({
        target: withNames(`${request.method} ${pathname}${search}`),
        ...(text === "" ? {} : { request: withNames(text) }),
        status: answer.status,
        body: withNames(path === "/metadata" ? cut(body) : body),
      });
      return new Response(body, { status: answer.status, headers: { "content-type": "application/fhir+json" } });
    },
  });
  try {
    const connection = { apiPath: server.basePath, authMethod: "none", user: "", password: "" };
    await everyCall(openContext(recorder.port as number, { connection }), withIds);
  } finally {
    await recorder.stop(true);
  }
  const directory = join(import.meta.dir, "..", "fixtures", server.name);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "answers.json"), `${JSON.stringify(answers, null, 2)}\n`);
}
