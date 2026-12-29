/**
 * What both live checks call the built bundle with. It imports nothing of the package but the bundle it is given.
 * What it is given comes by standard input, since a password is in it.
 */
import { lookup } from "node:dns";
import { text } from "node:stream/consumers";
import { pathToFileURL } from "node:url";

// oxlint-disable-next-line typescript/no-explicit-any -- the bundle is read as JavaScript, as Studio reads it.
export type Loose = any;

export const input = JSON.parse(await text(process.stdin)) as Loose;
const { default: record } = (await import(pathToFileURL(input.bundle).href)) as { default: Loose };
export const { impl, functions } = record as Loose;

const CALL_MS = 120_000;
export const context = (signal: AbortSignal = AbortSignal.timeout(CALL_MS)) => ({
  deadline: Date.now() + CALL_MS,
  signal,
  env: { get: () => undefined },
  socketEgress: { lookup: () => lookup },
});

const EDITOR = {
  readOnly: false,
  sendsStatements: true,
  allowExternalFileAccess: false,
  refuseWrites: false,
  managed: false,
  literalSeedFile: false,
};
export const READ_ONLY = { policy: { ...EDITOR, refuseWrites: true } };

/** Everything the package answered or refused, to look for a password in. */
const seen: string[] = [];
export function note<T>(answer: T): T {
  seen.push(JSON.stringify(answer) ?? "");
  return answer;
}

export async function open(connection: object, tls: object, rest: object = {}): Promise<Loose> {
  const { handle, ...told } = await impl.open({
    ...context(),
    engine: "redshift",
    connectionId: "live",
    connection,
    tls,
    egress: { blocksPrivateHosts: false, source: "default" },
    trust: { certificates: [] },
    policy: EDITOR,
    ...rest,
  });
  note(told);
  return { handle, ...told };
}

export const close = (handle: Loose) => impl.close(handle, context());

export const execute = (handle: Loose, statement: string, request: object = {}, signal?: AbortSignal): Promise<Loose> =>
  impl.console.execute(handle, { statement, page: { limit: 1_000, offset: 0 }, ...request }, context(signal));

export const PULL = { maxRows: 5_000, maxBytes: 4 * 1_048_576, measure: () => 1, readsNextRowBytes: true };

/** The rows of a statement's result, all that were asked for. */
export async function rows(handle: Loose, statement: string, request: object = {}): Promise<Loose[]> {
  const { results } = await execute(handle, statement, request);
  const read: Loose[] = [];
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- one pull follows another.
    const batch = await results[0].next(PULL);
    read.push(...batch.rows);
    if (batch.done) break;
  }
  await results[0].close();
  return note(read);
}

export const tree = async (handle: Loose, request: object): Promise<Loose> =>
  note(await impl.objects.tree(handle, request, context()));

/** What a call was refused with. */
export async function refusal(call: Promise<unknown>): Promise<Loose> {
  const error: Loose = await call.then(
    (answer) => {
      throw new Error(`expected a refusal, got ${JSON.stringify(answer)?.slice(0, 200)}`);
    },
    (thrown: unknown) => thrown,
  );
  const own = Object.getOwnPropertySymbols(error).map((key) => error[key]);
  return note({
    message: error.message as string,
    ...Object.assign({}, ...own.filter((each) => typeof each === "object")),
  });
}

export function holds(condition: boolean, what: unknown): void {
  if (!condition) throw new Error(`it does not hold: ${typeof what === "string" ? what : JSON.stringify(what)}`);
}

const runtime = process.versions.bun === undefined ? `Node.js ${process.versions.node}` : `Bun ${process.versions.bun}`;
let failed = 0;
let passed = 0;

/** Runs one check and prints its line, with what it answered where it answered something. */
export async function check(name: string, work: () => Promise<unknown>): Promise<void> {
  try {
    const answer = await work();
    passed += 1;
    console.log(`  passed  ${name}${answer === undefined ? "" : `: ${String(answer)}`}`);
  } catch (error) {
    failed += 1;
    console.log(`  FAILED  ${name}: ${(error as Error).message}`);
  }
}

export function finish(password: string): void {
  if (seen.some((text) => text.includes(password))) {
    failed += 1;
    console.log("  FAILED  an answer holds the password");
  }
  console.log(`${runtime}: ${passed} passed, ${failed} failed`);
  process.exitCode = failed === 0 ? 0 : 1;
}
