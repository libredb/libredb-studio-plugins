/** What the live check's servers hold: made-up people with every kind of value, a film, and numbers for long results. */
import { ask, asked, type Server, signedIn } from "./stack";

/** How many nodes have a number, where the length of a result is what is looked at. */
export const NUMBERS = 1_500;

const SCHEMA = `name: string @index(term, exact) @lang .
age: int @index(int) .
email: string @index(hash) @upsert .
height: float .
worth: bigfloat .
big: int .
born: datetime @index(year) .
alive: bool @index(bool) .
nick: [string] @index(term) .
place: geo @index(geo) .
secret: password .
friend: [uid] @reverse @count .
boss: uid .
<film/title>: string @index(exact) .
User.email: string @index(hash) .
number: int @index(int) .
next: [uid] .
type Person {
name
age
email
height
worth
big
born
alive
nick
place
secret
friend
boss
}
type <film/Show> {
<film/title>
<~friend>
}
type User {
User.email
}`;

const PEOPLE = `<0x10> <dgraph.type> "Person" .
<0x10> <name> "Ada" (origin="made up") .
<0x10> <name> "Ada in Turkish"@tr .
<0x10> <age> "36" .
<0x10> <email> "ada@example.org" .
<0x10> <height> "1.7" .
<0x10> <worth> "12345678901234567890.123456789" .
<0x10> <big> "9007199254740993" .
<0x10> <born> "1990-12-10T09:30:00Z" .
<0x10> <alive> "true" .
<0x10> <nick> "A" .
<0x10> <nick> "Countess" .
<0x10> <place> "{'type':'Point','coordinates':[28.97,41.01]}"^^<geo:geojson> .
<0x10> <secret> "hunter2hunter2" .
<0x10> <friend> <0x11> (since="2019") .
<0x10> <friend> <0x12> (since="2021") .
<0x10> <boss> <0x12> .
<0x11> <dgraph.type> "Person" .
<0x11> <name> "Bob" .
<0x11> <age> "42" .
<0x11> <email> "bob@example.org" .
<0x11> <friend> <0x12> .
<0x12> <dgraph.type> "Person" .
<0x12> <name> "\\u015eule" .
<0x12> <age> "42" .
<0x13> <dgraph.type> "film/Show" .
<0x13> <film/title> "A film" .
<0x14> <dgraph.type> "User" .
<0x14> <User.email> "user@example.org" .`;

async function write(server: Server, rdf: string, headers: Record<string, string>): Promise<void> {
  await asked(server, "/mutate?commitNow=true", { body: `{ set {\n${rdf}\n} }`, type: "application/rdf", headers });
}

/** The users of a server with access control lists: ann may read names and types, and nora nothing. */
export const USERS = Object.freeze({ ann: "password-of-ann-1", nora: "password-of-nora-1" });
const RIGHTS = ["name", "dgraph.type"].map((predicate) => `{predicate: "${predicate}", permission: 4}`).join(", ");

export async function seed(server: Server): Promise<void> {
  const headers = await signedIn(server);
  await asked(server, "/alter", { body: SCHEMA, type: "text/plain", headers });
  await asked(server, "/assign?what=uids&num=10000", {}, true);
  await write(server, PEOPLE, headers);
  const number = (at: number): string => {
    const uid = (of: number) => `<0x${(0x1000 + ((of - 1) % NUMBERS)).toString(16)}>`;
    return [
      `${uid(at)} <number> "${at}" .`,
      ...[7, 31, 77].map((step) => `${uid(at)} <next> ${uid(at + step)} .`),
    ].join("\n");
  };
  await write(server, Array.from({ length: NUMBERS }, (_, at) => number(at + 1)).join("\n"), headers);
  if (server.password === undefined) return;
  const users = Object.entries(USERS).map(([name, password]) => `{name: "${name}", password: "${password}"}`);
  for (const query of [
    `mutation { addUser(input: [${users.join(", ")}]) { user { name } } }`,
    `mutation { addGroup(input: [{name: "readers", rules: [${RIGHTS}]}]) { group { name } } }`,
    'mutation { updateUser(input: {filter: {name: {eq: "ann"}}, set: {groups: [{name: "readers"}]}}) { user { name } } }',
  ]) {
    // oxlint-disable-next-line no-await-in-loop -- the group is there before the user goes into it.
    await asked(server, "/admin", { body: JSON.stringify({ query }), headers });
  }
  // The server reads the rights of its users anew only now and then.
  for (let isKnown = false; !isKnown;) {
    const body = JSON.stringify({ query: "{ q(func: has(name)) { name } }" });
    // oxlint-disable-next-line no-await-in-loop -- asked again only after it was not so.
    const answer = await ask(server, "/query", { body, headers: await signedIn(server, "ann", USERS.ann) });
    isKnown = JSON.stringify(answer).includes("Ada");
    // oxlint-disable-next-line no-await-in-loop -- as above.
    if (!isKnown) await Bun.sleep(1_000);
  }
}

/** One more name, which the witnesses have to see. */
export async function writeOneMore(server: Server): Promise<void> {
  await write(server, '<0x13> <name> "One more" .', await signedIn(server));
}

const EVERYTHING = `{
  named(func: has(name)) { uid expand(_all_) { uid } }
  numbered(func: has(number)) { uid number next { uid } }
  typed(func: has(dgraph.type)) { uid dgraph.type <film/title> User.email }
  graphql(func: has(dgraph.graphql.schema)) { uid dgraph.graphql.schema }
}`;

/** What the server holds, in parts by name: a write, or a change of the schema, changes one. */
export async function witnessesOf(server: Server): Promise<Readonly<Record<string, string>>> {
  const headers = await signedIn(server);
  const read = async (query: string): Promise<string> => {
    const { data } = (await asked(server, "/query?ro=true", { body: JSON.stringify({ query }), headers })) as {
      data?: unknown;
    };
    // The order of the fields of expand changes from run to run.
    const sorted = (_name: string, value: unknown): unknown =>
      typeof value === "object" && value !== null && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1)))
        : value;
    return JSON.stringify(data, sorted);
  };
  const state = (await ask(server, "/state", { headers })) as Record<string, unknown> & {
    groups: Record<string, { tablets: object }>;
  };
  return {
    schema: await read("schema {}"),
    data: await read(EVERYTHING),
    "the last uid": String(state.maxUID),
    "the predicates of the cluster": Object.values(state.groups)
      .flatMap(({ tablets }) => Object.keys(tablets))
      .sort()
      .join(),
  };
}
