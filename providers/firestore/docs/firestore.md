# Firestore

`@libredb/provider-firestore` connects LibreDB Studio to one Cloud Firestore database in Native mode over the REST v1 API, as a read-only explorer, signed in with Google credentials and no Google SDK.
The engine's full declaration is the manifest, `libredb-provider.json`.

## Connection

The fields are `database` (the Google Cloud project id, required), `schema` (the database id, `(default)` where empty) and `password` (the credential).
A project id or database id that breaks Firestore's id rules is refused by name before anything is sent; spaces are refused, never trimmed (`src/connection-options.ts`).
There is no TLS mode to choose, and an SSH tunnel is refused by name, because the provider reaches several Google hosts.
A database in Datastore mode is refused on connect.

The password field holds a service-account key JSON, an authorized-user JSON or an access token (`src/google/credentials.ts`).
A pasted access token lasts about an hour and is never refreshed.
An empty field signs in as the server's own Google identity, only on a connection Studio's host opens as managed and not as a row of a seed file read in literal mode (`SEED_LITERAL_VALUES`), and only when `FIRESTORE_SERVER_CREDENTIALS` is exactly `true` (`src/credential-policy.ts`).
That identity is read in Application Default Credentials order: the file `GOOGLE_APPLICATION_CREDENTIALS` names, then gcloud's well-known file under `HOME` (or `APPDATA` on Windows), then the metadata server at `GCE_METADATA_HOST` or `metadata.google.internal`.

`FIRESTORE_EMULATOR_HOST`, set on the server as `host:port` with no scheme, sends every Firestore connection of that server to the emulator over plain HTTP.
While it is set, a pasted credential is refused and no other variable is read.

The open reads the database resource, which reads no document, or one page of collection ids on the emulator.
Every request is bounded by the open's statement timeout plus 5 seconds.
Of an answer whose documents are read as Studio asks for them, only the time spent waiting for Firestore counts.

## What it supports

The tree lists the top-level collections, sorted by UTF-8 bytes; expanding a collection's fields samples 20 documents, which are 20 billed reads (`src/objects.ts`).
The Keys panel lists documents and subcollections at any depth, one level per page, up to 1,000 keys a page (`src/key-scan.ts`).
The Source tab shows one document's data as JSON.
The overview is the one monitoring panel, and Test Connection answers what the connect probe found, sending nothing.

The console reads a subset of the Admin SDK's namespaced query chain, starting at `db`, and compiles it to one REST request; it never runs the text as JavaScript (`src/console/parser.ts`, `src/console/compile.ts`).
It takes `collection`, `collectionGroup`, `doc`, `getAll`, `listCollections`, `listDocuments`, `where`, `orderBy`, `limit`, `offset`, cursors, `select`, `findNearest`, `count`, `aggregate`, `explain` and `get`.
A query without `limit` reads 100 documents; `limit` and `offset` go up to 1,000.
A running statement can be cancelled by its run id, and one whose rows are still read until its result is closed.
The plan is Query Explain with `analyze: false`, which plans the query without running it (explain format `plan-rows`).

## What it refuses

Firestore is read-only: the manifest states `writeReach` none and every write path absent.
Studio sends Firestore only the seven read requests of the package's closed table (`src/requests.ts`), and the transport sends nothing else.
Before anything is sent, the console refuses every write method (`set`, `add`, `update`, `delete`, `create`, `batch` and the modular `setDoc`, `addDoc`, `updateDoc`, `deleteDoc`, `writeBatch`, `runTransaction`), a second statement, the modular API, variables, `limitToLast` and `doc()` without an id.
Such a refusal is answered as not sent, with its place in the statement.
A statement longer than 64 KiB is refused (`statementLanguageData.confirmation.maxTextBytes`).
Bound parameters, transactions and maintenance are not offered.

Agent mode reads metadata only (`src/agent-statement.ts`, `src/agent-client.ts`): one statement per read, among the root or a named document's collection ids, one whole collection's or collection group's document count, and whether a named document exists with its create and update times.
It never reads a document id or path, a field name or a field value, and a count narrowed by a filter is refused.
Each request is charged to the run's read allowance before it is sent, and a result past the row budget is refused, never cut.
On a session opened for the agent, the console, the Keys panel and the Source tab are refused and fields are never sampled (`src/agent-surface.ts`).
MCP is closed on Firestore: the manifest states neither `mcp.exposable` nor `mcp.statementRead`, since every read is billed and nothing bounds billed reads across MCP calls.

## How a large result is read

A result of up to 256 KiB of text is read whole, with its row count and its warnings.
Of a larger one Studio gets the rows of the documents that came first, and the others as it asks for them (`src/console/reading.ts`).
Its columns are the fields of the documents so far, and a later document adds those that none before it had.
The bound of 500 columns holds over all of them; the row count, the columns past the bound and the documents that are missing are told once the last row was read.
The column types are those of the documents read first, and a warning names the columns in which later ones hold another type.
Where Firestore fails behind its first documents, the read that finds this fails with Firestore's words, and no row count is told.

Up to 4 MiB of an answer are read ahead and wait as the bytes that came, without the spaces Firestore indents them with (`src/answer-list.ts`).
An answer of that size gives its connection back at once.
What is past it stays on the connection, and the request stays open at Firestore until its rows are read or its result is closed, which Studio does after a page has waited 60 seconds.
These answers have connections of their own, up to 1,000 of them, so a result that waits holds up no other request.
Whether and when Google itself ends an answer nobody reads was not measured; a result that was ended that way fails, and is not told as whole.

A document of about 1 MiB of text or more is announced to Studio before it is made, so that Studio makes room for it.
One document may take 32 MiB as Firestore sends it and hold 2,200,000 values, lists and maps, each of which is a JSON object of its own there; `.select(...)` reads less of one.
The lists and maps of a document with more than 250,000 items, and 1 MiB or more of text, are shown as text, and a warning names their columns.

`getAll` asks for 100 documents first and then for as many as take about 4 MiB at what those before weighed, 1,000 at most (`src/console/requested.ts`).
Every later request reads as of the latest `readTime` the first one answered, so all of them are of one moment.
Firestore reads as of a time for an hour, so a result that is still read after that fails and says so.
Firestore answers them in an order of its own, so a document waits for its turn, 4 MiB of them at most.
Where more would wait, the request is ended and the documents whose turn has not come are asked for again, fewer at a time, so Firestore bills those that had come twice.
A document named again in a later request is read, and billed, again.

A listing and `explain` keep the names of their documents and none of their fields.
What the package reads for itself, the field samples, the Keys panel, the Source tab and the agent's reads, is read whole, with at most 2,000,000 values in one answer.

Measured on Node.js 24 over a scripted server, the memory each took over the idle process and the time to the first row:

| Result | Read whole | Read as asked |
| --- | --- | --- |
| 1,000 documents of 60 KB | 235 MiB, 175 ms | 92 MiB, 7 ms |
| 65 documents of 1 MiB | 263 MiB, 171 ms | 53 MiB, 13 ms |
| Ten results of 1,000 documents of 60 KB that wait | 1,039 MiB, 1,653 ms | 90 MiB, 34 ms |
| One document of 1,048,000 nulls | 216 MiB, 239 ms | 133 MiB, 506 ms |
| One document of 1,048,000 empty maps | 323 MiB, 498 ms | 206 MiB, 697 ms |

Of the two single documents the time is that to the row, since it is their only one.

## Measured against a live server

`tests/live/firestore-large-result-live.ts` reads large results from the emulator, under Bun and under Node.js with an old space of 96 MiB; `bun run live:large-result` runs it.
It has not run against Google's hosted Firestore.
`tests/live/firestore-evidence-plan.ts` is the data the captures were recorded from.
The captures under `tests/fixtures/firestore/1.22.0/` (browse, console, surface, empty, datastore) were recorded from `cloud-firestore-emulator` 1.22.0 (jar SHA-256 `9b6498b7f62714d67f48f59b3818883cd682dbcd46b9f59511de81c97bb5166c`) on 2026-10-12, as `tests/fixtures/firestore/1.22.0/manifest.json` records, over the seed `tests/fixtures/docker/firestore/seed.json`; `tests/integration/firestore-provider.test.ts` replays them.
`tests/fixtures/firestore/1.22.0/agent-boundary/boundary.json` records the emulator's answers to the agent's reads.
A Studio script that was not ported recorded it, so it is a frozen capture; the `run.sh` beside it starts the emulator it was taken on, `gcr.io/google.com/cloudsdktool/google-cloud-cli:587.0.0-emulators` (`sha256:8d8573471c489a409f03891d2c24d177fa531276184f7002b9a2d853d1b3ed54`).
The emulator proves no authentication, IAM, index error or Query Explain, so the integration test builds those answers itself.
Google's hosted Firestore has no version of its own; the manifest's `compatibility` names the emulator, 1.22.0.

## Security

- The server's own Google identity is used only on a server-written connection, and only when `FIRESTORE_SERVER_CREDENTIALS` is exactly `true` (`src/google/server-identity.ts`).
- A connection accepts only the three kinds above.
- The token endpoint and the metadata path are constants; every URL a credential JSON carries, `token_uri` included, is dropped.
- A service-account key's `private_key_id` is sent as the assertion's `kid`, and an authorized user's `quota_project_id`, held to the project id rule, is sent as `x-goog-user-project`.
- Every request to a credential endpoint uses one socket, checks TLS against the host and refuses a `101` answer (`src/google/token-source.ts`).
- Each connection holds its own token cache.
- No refusal carries a key, a token, a refresh token, a client secret or a key id: a server's text that holds a form of one is withheld whole, before it is cut to 300 characters (`src/server-text.ts`).
- A message of the server longer than 65,536 characters is left out, and a sentence that says so stands in its place.
  The status, the reason, the retry delay and the permission's name of an error answer are held to the same check and the same bound, and cut to 300 characters.
  The link that turns a disabled API on is held to the check too, and left out when it is longer than 2,000 characters.
  The check looks for the access token the request carried as well as for the credential's own secrets.
- The package reads only the environment variables its manifest declares: `FIRESTORE_EMULATOR_HOST`, `FIRESTORE_SERVER_CREDENTIALS`, `GOOGLE_APPLICATION_CREDENTIALS`, `GCE_METADATA_HOST`, `APPDATA` and `HOME`.
- Every socket dials through the socket egress service Studio's host passes on each call (`src/egress.ts`); the metadata server alone dials through the metadata egress service, which the manifest's grant says Studio hands only to an operator-seeded connection whose operator set `FIRESTORE_SERVER_CREDENTIALS=true`.
