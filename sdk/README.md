# LibreDB provider SDK

`@libredb/provider-sdk` is what a provider package of LibreDB Studio is written against.
A provider package teaches Studio one or more database engines: Studio defines what is to be done, and the package does it for its engine.
The package is a directory with a `package.json`, a manifest named `libredb-provider.json` and a build that writes one ES module bundle.
Studio checks the package, imports the bundle into its own process and calls it through the shapes this SDK declares.

This guide is the order of work, from an empty directory to a package Studio admits.
The rules themselves are the [provider contract](CONTRACT.md), and each rule is held by the SDK's code, its docblocks and its tests.

## Before you start

The SDK serves provider contract 0.1, the string `0.1` a manifest's `contract` names.
Studio admits a manifest only when that string is the contract Studio serves, so pin the SDK to one exact version and move to a new one when Studio does.

Install it from npm at one exact version: `npm install --save-exact @libredb/provider-sdk@<version>`.
The package holds the built modules with their declarations, the manifest schema, the smallest manifest, this guide and the contract.
To try an SDK that is not released yet, build its tarball from a checkout of libredb-studio-plugins with `bun run pack -- --out <directory>` in the SDK's directory and install the file it prints with npm.
It runs under Node.js 24 and under Bun.

## 1. Lay out the package

```text
package.json             name, version, "type": "module", a "build" script
libredb-provider.json    the manifest
src/index.ts             the entry: default-exports what defineProvider returns
build.mjs                the build the "build" script runs
```

`package.json` names the package and its version, both of which become path segments of the directory Studio reads it from.
Its `build` script is any command that takes `--outdir <absolute directory>` and writes the bundle there; the pack step runs it with Bun's shell from the package's directory.
Studio's own provider packages hold their build to `node <file>` for a JavaScript module the package holds, a rule of Studio's repository and not of the pack step.
The package declares the SDK and its drivers as its own dependencies; Studio installs none of them for it.

## 2. Start from the smallest manifest

Copy `@libredb/provider-sdk/smallest-manifest.json` to `libredb-provider.json`.
It is a valid manifest of one engine that states only what every engine must state.

Then change it to describe your engine:

- `engines[].id` is the engine's type id, the name connections and seeds use, and `displayName` is what users read.
- `runtime.entry` is the package-relative path of the bundle your build writes.
- `calls` says which calls your code answers beyond the mandatory ones.
  Write `not-offered` for each call you do not implement, and `not-offered` for each monitoring panel of an engine whose package does not offer `monitoring.panel`.
- `connection` lists the contract's connection fields the engine reads, its defaults, its TLS modes and whether an SSH tunnel may reach it.
- `compatibility` names each product you measured the package against, with the versions you tested.

Leave a member out where your engine has none of it.
An optional member's absence is its only spelling of none, and the validator refuses a member stated at the value its absence already reads as (`default-stated`).
`@libredb/provider-sdk/absent-readings` is the table of those values.

Check the manifest as Studio will, with the schema the SDK ships:

```ts
import { readFileSync } from "node:fs";
import { compileManifestValidator, refusalSentence } from "@libredb/provider-sdk/manifest";

const schema = readFileSync(new URL(import.meta.resolve("@libredb/provider-sdk/manifest.schema.json")));
const verdict = compileManifestValidator(schema).validate(JSON.parse(readFileSync("libredb-provider.json", "utf8")));
if (!verdict.admitted) for (const refusal of verdict.refusals) console.error(refusalSentence(refusal));
```

Run that check in a test of your package.

## 3. Write the entry

The entry default-exports the record `defineProvider` builds from the manifest and the implementation.

```ts
import { defineProvider, rowsSource } from "@libredb/provider-sdk/calls";
import { providerError } from "@libredb/provider-sdk/errors";
import manifest from "../libredb-provider.json" with { type: "json" };

export default defineProvider(manifest, {
  async open(ctx) {
    // Resolve every host through ctx.socketEgress, then dial the checked address.
    return { handle: await connect(ctx) };
  },
  async close(session) {
    await session.end();
  },
  async health(session) {
    return { databaseSize: await session.size(), cacheHitRatio: "N/A", slowQueries: [], activeSessions: [] };
  },
  console: {
    async execute(session, request, ctx) {
      const { columns, rows } = await session.run(request.statement, ctx.signal);
      return { results: [rowsSource(columns, rows, rows.length)], warnings: [], executionTimeMs: 0, pageApplied: false };
    },
  },
});
```

`open`, `close`, `health` and `console.execute` are mandatory.
Every other call is a facet: implement exactly the facets the manifest offers, since `defineProvider` refuses both a facet offered and missing and one implemented and not offered.
`defineProvider` throws a `ProviderDefinitionError` naming every refusal, so a record that does not match its manifest fails when the entry loads.

Each call gets a context:

- `ctx.deadline` and `ctx.signal`: one deadline for the whole call, and a signal that aborts at it or when the caller goes. Stop work when the signal aborts.
- `ctx.env`: the environment variables `runtime.env` declares, read with `ctx.env.get(name)`. A package never reads `process.env`.
- `ctx.socketEgress`: the host's lookup. Resolve every host you dial through it, so the socket gets only an address Studio's egress rule admits.

The transports of `@libredb/provider-sdk/net` keep a connection for the next request.
Send a request whose server is known to write bytes past the end of its answer with `closesConnection: true`: the next request on that connection could read them as its own answer, and opens a new one instead.
Through a tunnel the origin is the tunnel's local end, and every request's Host names it.
Where the server answers only to its own name, state that host and port as the transport's `authority`: the Host is then written from it, and the socket, its lookup and the TLS identity stay as they are.
Ask `neverSent` of the failure of a request its signal stopped before you end what it began on the server: it is true only where nothing of the request left the process.

Requests and contexts arrive frozen: build new objects instead of changing them.
A request field such as `params`, `offset`, `readOnly` or `plan` reaches the package only where `calls.console.execute.honours` lists it.

Where your driver can read a result row by row, answer it with `readerSource` in the place of `rowsSource`, its rows held in a `rowQueue` where the driver pushes them, so a result of millions of rows takes no more of Studio's memory than a small one; `CONTRACT.md` says what its close has to do.
Over HTTP, send the request with the text transport's `requestInParts`, which hands you the answer's body a part at a time.

Where a cell is a JSON document your driver parsed and the parse changed a number in it (`parseChangesNumber` in `@libredb/provider-sdk/values`), state the document's own text in the source's `jsonTexts`, so Studio can write the number the engine sent.

For an engine whose state is not a database size and a table count, such as a message broker, state its own figures in the overview panel's `metrics`; `CONTRACT.md` says what each may hold and which Studio reads it.

Where your sessions list shows the statement each session's client sent, hand the server's text to `readStatementSender` in `@libredb/provider-sdk/sql` with your engine's grammar: it takes the comment of the sending tool out of the statement and answers the session's `sender`; `CONTRACT.md` says what it may hold and which Studio reads it.
The statement it answers is cut at `STATEMENT_SENDER_MAX.statement`, 500 characters, so keep the server's text yourself where you need all of it.

For an engine whose objects hold bytes to download, such as files, state `hasContent` on their kind and offer `objects.content`: it states an object's size and revision, then answers ranges of that revision of at most `CONTENT_CHUNK_MAX_BYTES`.
State `hasContentVersions` beside it only where a stat reads the older version its request names.
`CONTRACT.md` says what each request and answer may hold and which Studio reads it.

For an engine whose objects can be made from a file, state `takesUpload` with the largest file on their kind, state the write path `safeguards.writePaths.objectUpload`, and offer `objects.upload`: it looks at what is there, then puts the file whole, or in parts of `UPLOAD_PART_BYTES` where it is larger.
A kind whose largest file fits one part is sent `look` and `whole` alone.
Raise an error only for a write that was not carried out, and answer `{ unconfirmed }` for one that was sent and whose outcome you do not know.

Raise a failure with `providerError(kind, details)`, its kind one of `PROVIDER_ERROR_KINDS`, so Studio can tell a lost connection from a refused login or a bad statement.
Where the engine names the place of a fault in the statement, state it as `position` on the `query` error, from 1 in UTF-16 code units, so Studio can answer where the statement went wrong.
Where your own parser refuses a statement before it is sent, raise `refused-before-send` with `outcome: "not-sent"`, and state the place the same way.
A Studio that does not read the place on this kind, which is every one up to 2.7.0, answers the refusal without it.
Studio shows a package's own words only where the engine's grant allows them; otherwise it answers its own sentence naming the error's code.

## 4. Add the function table, where you need one

Some manifest members name a function instead of stating data: an agent overlay's catalog composers, a dialect row's request functions, a confirmation reader and others.
`FUNCTION_TABLE_SLOTS` in `@libredb/provider-sdk/calls` lists every such slot.
Pass the functions as the third argument of `defineProvider`, keyed by engine id and then by the name the manifest states:

```ts
export default defineProvider(manifest, impl, { exampledb: { readConfirmation } });
```

The table and the manifest are held to each other both ways: every name stated is a function of the table, and the table holds no other name.
Studio calls such a function on its server only, and holds its answer to the slot's form where the SDK states one (`checkFunctionAnswer`).
A confirmation reader gets the statement and, from a Studio that hands it, the connection's read-only mode and declared fields (`ConfirmationConnection`), never a secret, so it can refuse a write the connection does not allow in place of asking about it, and never asks less for having been told; `CONTRACT.md` says what it holds.
A name at an SQL writing or migration DDL slot may instead be one of Studio's shared functions, `SHARED_SQL_WRITING_FUNCTIONS` and `SHARED_MIGRATION_DDL_FUNCTIONS` in `@libredb/provider-sdk/sql`, which needs no table entry.

## 5. Build the artifact

The build writes the bundle at `runtime.entry` under `--outdir`, with every file the bundle loads, and writes no `package.json` or `libredb-provider.json` there.
Bundle the SDK and every driver into it: a module of the artifact may import only files inside the artifact and Node.js built-ins.
The artifact holds no TypeScript file, and no module of it loads code at run time by a computed `import()` or `require()` or through `createRequire`.
An operator's providers directory admits no native addon: a `.node` file is refused there, and so is a manifest that declares `runtime.native`, unless every entry states `neededWith`, the variable without which the package never loads it, and that variable is unset or empty on the server.

A build with esbuild is one command:

```sh
esbuild src/index.ts --bundle --format=esm --platform=node --target=node24 --outfile="$OUTDIR/dist/index.mjs"
```

The artifact is the build's output with the package's `package.json` and `libredb-provider.json` beside it at its root.

## 6. Test it

`@libredb/provider-sdk/testing` is for tests only; Studio never loads it.

- `serve(record)` puts the record behind a memory transport that frames every call as JSON through the value codec, with the checks Studio's host runs before and after each call. A test that drives the served record calls the package as Studio does.
- `checkRequestReader`, `checkConfirmationReader`, `checkAgentReading` and `checkAgentCard` hold a request reader, a confirmation reader, a curated agent reading and a recommendation card to what Studio's host does with each.
- `memoryByteTransport` is the byte transport of `@libredb/provider-sdk/net` with no socket, answered by the test, so a client written over it runs its own request and answer rules in a test.

Test against a real server as well: the manifest states what the engine does, and only the server shows whether it is true.

## 7. Install it in Studio

1. Place the artifact in a providers directory as `<name>/<version>/`, or `@<scope>/<name>/<version>/` for a scoped name.
   In a checkout of Studio, `bun scripts/providers-pack.ts --out <absolute directory> <absolute package directory>` runs your build and places the artifact with the checks admission runs.
   Both paths are absolute, and the output directory already exists outside the checkout; the command refuses a relative path with exit code 2.
2. Write the directory's lock, which pins every file by its SHA-256 digest: `npx @libredb/studio providers lock --dir <absolute directory>`.
   Write it again after every change in the directory.
3. Start Studio with `LIBREDB_PROVIDERS_DIR` set to the directory.
   At boot Studio checks each package against its lock, validates its manifest, imports its entry and checks the record; a package it refuses is logged with the reason and serves no engine.

Studio grants a package placed this way no claim of its own: every claim, such as the write reach or what MCP may read, is read at its most restrictive value, and it gets no state directory.
A package that is in the provider catalog, `@libredb/provider-catalog`, and that Studio installed itself gets its state directory and the claims its manifest's `grants` state; a row the operator wrote for it takes the place of those claims.
An operator grants claims with a grants file passed to the lock command as `--grants <absolute file>`.
The grammar and language digests a grant row names are the ones `engineDigests` in `@libredb/provider-sdk/digests` computes.
How Studio finds, checks and loads a package is Studio's to describe, in its [provider host document](https://github.com/libredb/libredb-studio/blob/main/docs/PROVIDER_HOST.md).

## Entry points

Import the SDK by these specifiers only.

| Specifier | What it holds |
|---|---|
| `@libredb/provider-sdk` | Every export of the module entries below except `@libredb/provider-sdk/manifest-schema`, `@libredb/provider-sdk/grpc` and `@libredb/provider-sdk/testing`; the JSON files are read by their own specifiers. |
| `@libredb/provider-sdk/manifest` | The manifest types, the schema digest, the validator and its refusals. |
| `@libredb/provider-sdk/manifest.schema.json` | The manifest's JSON Schema, which the validator compiles. |
| `@libredb/provider-sdk/smallest-manifest.json` | The smallest valid manifest, the starting point of a new package. |
| `@libredb/provider-sdk/absent-readings` | The value each optional manifest member's absence reads as. |
| `@libredb/provider-sdk/compose` | A manifest segment composed with every left-out member at its absent reading, and the object model of a connection that reaches the whole server. |
| `@libredb/provider-sdk/digests` | The grammar and language digests a grant names. |
| `@libredb/provider-sdk/manifest-schema` | The schema's text as a module, for a host that bundles its code. |
| `@libredb/provider-sdk/values` | The value codec and the readers of a value's JSON text. |
| `@libredb/provider-sdk/errors` | The error kinds, the error record's fields and `providerError`. |
| `@libredb/provider-sdk/calls` | The call shapes, `defineProvider`, the function table's slots and the result helpers. |
| `@libredb/provider-sdk/sql` | The SQL grammar facts, the statement splitter and keyword readers, the reader of who a statement's comment says sent it, and Studio's shared SQL writing and migration DDL functions. |
| `@libredb/provider-sdk/agent` | What an SQL dialect composes the agent's catalog statements with. |
| `@libredb/provider-sdk/rows` | Column naming and rows keyed by position. |
| `@libredb/provider-sdk/console` | The console grammar for HTTP-shaped and command line consoles, and its JSON values. |
| `@libredb/provider-sdk/vector` | The checks and readers every vector engine shares. |
| `@libredb/provider-sdk/objects` | The order of object paths. |
| `@libredb/provider-sdk/net` | The HTTP request a provider dials with, text and bytes, and `sigV4Signer`, which signs a text request with AWS Signature Version 4 and refuses a query, a path that a service would rewrite and a body of bytes. |
| `@libredb/provider-sdk/xml` | A bounded XML reader. |
| `@libredb/provider-sdk/tokenizer` | The editor tokenizer an engine states as data, and its interpreter. |
| `@libredb/provider-sdk/completion` | The editor completions an engine states as data, and their interpreter. |
| `@libredb/provider-sdk/plan` | The plan tree a plan reader answers, and the formatters of a plan's amounts. |
| `@libredb/provider-sdk/grpc` | The gRPC channel, its credentials and its TLS reader; needs the optional peer `@grpc/grpc-js`. A package whose server ends a call that was silent for long states the pause between two pings as `keepaliveTimeMs`. A unary call that must be waited for once it was sent, as a commit is, takes the stop as `signalUntilSent`. |
| `@libredb/provider-sdk/testing` | The memory test transport and the checks, for tests only. |
| `@libredb/provider-sdk/fixtures/minimal-manifest.json` | A minimal manifest, a test input Studio's tests read. |
| `@libredb/provider-sdk/fixtures/tokenizer/command-words.json` | A tokenizer's command words, a test input Studio's tests read. |
| `@libredb/provider-sdk/fixtures/sql-writing-facts.json` | An engine's SQL writing facts, a test input Studio's tests read. |

## Where to go next

- The [provider contract](CONTRACT.md): what a package states, what it answers, and what a host refuses.
- A complete package written outside Studio against the packed SDK alone is Studio's out-of-tree acceptance fixture, [tests/fixtures/out-of-tree-provider](https://github.com/libredb/libredb-studio/tree/main/tests/fixtures/out-of-tree-provider).
