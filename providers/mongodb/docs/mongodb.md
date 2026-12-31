# MongoDB

`@libredb/provider-mongodb` connects LibreDB Studio to a MongoDB server through the official `mongodb` driver (8.0.0), which the package bundles.
Its `bson` 8.0.0 is patched by `patches/bson@8.0.0.patch`, to read a regular expression whose option letters BSON does not name and to hand over the values of a `distinct` as the bytes they came as.
The editor takes one JSON command envelope per run, and the agent and MCP read through a read-only profile the server must prove at open.

## Connection

The connection fields are `host`, `port` (default 27017), `user`, `password`, `database`, `connectionString` and `authSource`.
`authSource` is the database the user was created in; it is the manifest's own declared field, an identity value and not a credential.
Where `database` is named and `authSource` is empty, the server looks the user up in the named database, so a user created in `admin` needs `admin` as `authSource`.
Without a connection string, the package builds `mongodb://<user>:<password>@<host>:<port>/<database>?authSource=<authSource>`, leaving out what is empty; a missing host is refused.
The user, the password, the database and the authentication database are percent-encoded in it.
A connection string (`mongodb://` or `mongodb+srv://`) is used as written, and the dialog's paste reader claims both forms.
The database a connection is bound to is `database`, or the decoded path of the connection string, or `test` when neither names one.
Studio can fill `database` from the server's own list of databases, the ones the object tree shows, which leaves out `admin`, `config` and `local`.
A name chosen from the list leaves the login where it was: with a user typed and `authSource` empty, the dialog writes into it the database the connection named when the list was read, or `admin` where it named none.

TLS modes are `disable`, `require`, `verify-system`, `verify-ca` and `verify-full`.
`require` encrypts without checking the certificate chain; every other mode checks it unless the connection carries `rejectUnauthorized: false`, and a CA, client certificate and key from the form are passed to the driver, with a connection string too.
A stored `rejectUnauthorized` overrides the mode's default either way, so `rejectUnauthorized: false` turns the check off in a verifying mode too; Studio's connection form does not offer the field, but a seed, the stored connection or the API can carry it.
An SSH tunnel is offered.
Through a tunnel, the TLS server name and certificate check are for the tunnel's far end (`tests/integration/tunnel-tls-identity.test.ts`).
A connection that holds a connection string and has a tunnel on is refused before any socket opens, because the driver would dial the string's hosts past the tunnel.
A connection string that names `tlsCAFile`, `tlsCertificateKeyFile` or `tlsCRLFile` is refused: the CA, the client certificate and the client key are set in the SSL / TLS settings.
A pasted connection string with one of those parameters is refused in the same words, and the paste box is cleared.
A connection string that signs in with `MONGODB-AWS` or `GSSAPI`, or names `ENVIRONMENT` in `authMechanismProperties`, is refused: Studio signs in only with the credentials the connection states, its user and password, or a client certificate under SSL / TLS with `MONGODB-X509`.
A `?` in Database Name is refused where there is no connection string, since options go into the connection string; a database whose own name holds one is opened by a connection string with it written as `%3F`.
A connection string with `tlsAllowInvalidHostnames=true` or `tlsInsecure=true` is refused beside `verify-system` or `verify-full`, which check the server's name; a pasted string with `tlsAllowInvalidHostnames=true` fills `verify-ca`.

The manifest also declares two discoveries Studio runs:

- a Docker container of the `mongo` or the `percona/percona-server-mongodb` image carrying `MONGO_INITDB_ROOT_USERNAME` and `MONGO_INITDB_ROOT_PASSWORD` connects as the root user the image created, against `admin` (`src/discovery.ts`);
- a Kubernetes `MongoDBCommunity` resource connects one user from the Secret the resource names, built from fields alone (`src/resource-discovery.ts`).

## What it supports

The editor's command is a JSON object naming `collection`, `operation` and, optionally, `database`.
The operations are `find`, `findOne`, `aggregate`, `count`, `distinct`, `insertOne`, `insertMany`, `updateOne`, `updateMany`, `deleteOne` and `deleteMany`; any other is refused.
A `find` with no limit answers 100 documents.
The documents of a `find` and an `aggregate` are read as Studio asks for them: an answer of up to about 256 KiB and 10,000 documents is read whole, and a larger one is answered after as many, its cursor open until Studio closes the result.
The one document of a `findOne` is answered in the same way, and so are the values of a `distinct`, each a row of its field.
The server sends all of those in one reply of at most 16 MiB, which waits as its bytes until the last one was taken.
Of a larger answer the documents wait as the BSON the server sent, and the values of about 256 KiB of them, or of one that is larger, are made only as Studio takes their rows, without a wait for the server in between.
Studio takes every document the command answers, or as many as the 32 MiB of a page hold.
The driver holds a reply of the server until its last document was taken, and an index of about 1 KB of each document it handed over, more for one of many members.
So each reply is asked for as many documents as take about 1 MiB in the driver, by those in the reply before it, and up to 4 MiB once that much of the result was read, for each reply is a round trip.
The first reply is asked for 101, the number a server answers unasked.
The server ends a reply at 16 MiB, so the first one, and one whose documents turn out larger than those before them, holds up to that much.
Closing the cursor undoes nothing: a pipeline's `$out` or `$merge` has written before the server's first reply.
A document whose fields hold more than 250,000 items together shows each field that is a document or a list as its JSON text, and the result says in which columns.
An item is a member of a list, a key of a document or an empty one of either, at any depth; a binary value counts for two, and a document with a key that is a number below 5,000 for up to 115 more, since such a key can take 40 KB of memory by itself.
In such a text the fields of a document stand in the order they are stored in, and a field that is stored twice stands twice.
The columns are the keys of the documents read first, first seen first, and a later document adds the keys that none before it had.
The row count is stated where the cursor was read to its end, and a failure the server meets in a later document ends the page that reads it.
Values are read as Extended JSON (`{"$oid": ...}`, `{"$numberLong": ...}` and the others).
A `$numberInt` or a `$numberDouble` that is not written as such a number is refused before anything is sent, as a `$numberLong` is.
So are a `$numberInt` outside 32 bits, a `$date` such as `2025-02-31` whose month does not have that day, a `$binary` whose `base64` or `subType` is not written as such, a `$timestamp` whose `t` or `i` is not a whole number, and a `$minKey` or `$maxKey` with a value other than 1.
A regular expression is shown with the pattern and the option letters the server holds.
JavaScript need not be able to build it (`(?i)^vip`), and BSON need not name its letters (`/^vip/g`, as MongoDB's older `mongo` shell stored it).
A document's date outside JavaScript's range, 20 April -271821 to 13 September 275760, is shown as `<Date: out of range>`.

- Studio asks for confirmation before `deleteOne`, `deleteMany`, `updateOne`, `updateMany` and a pipeline with `$out` or `$merge` (`src/confirmation.ts`).
- The object tree has one container level, the database, and two kinds: collection (takes row writes) and view (its Source tab shows the view's definition as JSON).
- Maintenance: "Compact Collection" (`compact`) and "Validate Collection" (`validate`) per collection or over every collection of the bound database, "Check Collection" (`dbCheck`, one collection) and "Kill Operation" (`killOp` by operation id).
  Maintenance in a database other than the bound one is refused.
- Every monitoring panel is offered: overview, performance, slow queries, active sessions, tables, indexes and storage.
- A tree click writes a `find` or `count` command for a collection (`src/generators.ts`), and Generate Test Data writes an `insertMany` of generated documents (`src/test-data.ts`).
- Migration DDL is refused, since collections are schemaless.
- Cancel, transactions and the end of a scope are not offered.

## Agent mode and MCP

MongoDB has no read-only session or transaction, so the agent's boundary is the connection's user, and the package proves it when a connection that will send statements opens (`src/agent-boundary.ts`):

1. `buildInfo` must be MongoDB's: FerretDB, Percona Server for MongoDB and Atlas Data Federation are refused by the fields they answer, a DocumentDB, Cosmos DB or Firestore host is refused by name, and the answer must carry `version`, `versionArray` and the `wiredTiger` storage engine.
2. `connectionStatus` must list only the read role's actions on collections of the bound database (`system.*` excepted, but for `system.js`); an unknown action, another resource shape or another database is refused as too broad, and no read privilege at all as too narrow.
3. The server must refuse, with an authorization error, a delete of an `_id` no document holds in a collection named `libredb_agent_probe`, which it never creates; a server that runs it is refused as not enforcing authorization.

A refusal names its code: `PROFILE_UNSUPPORTED_TARGET`, `PROFILE_PRIVILEGES_TOO_BROAD`, `PROFILE_PRIVILEGES_TOO_NARROW` or `PROFILE_SERVER_UNENFORCED`.
The operations profile, which sends no statement, opens without this proof.

In front of the server, the agent's reader (`src/envelope.ts`, `src/agent-request.ts`) admits only `find`, `findOne`, `aggregate`, `count` and `distinct`, each with only the keys it honours, at most 4096 characters.
It refuses a write's payload, `$out` and `$merge` at any depth, the server-side JavaScript operators (`$where`, `$function`, `$accumulator`), every internal `$_` operator, and the diagnostic stages the read role would still answer (`$collStats`, `$planCacheStats`, `$currentOp`, `$listSessions`, `$queryStats` and their kind).
A command naming a database other than the bound one is refused before it is sent.
Each read carries `maxTimeMS` and runs in a session the package owns, which it kills when the server does not end the read (`src/agent-read.ts`).
A `find` is sent with a limit one past the row budget and an `aggregate` with a trailing `$limit`; a result past the row or byte budget is refused, never cut.
Where its documents have more than 250,000 items together, the rows from there on show their documents and lists as text, as the editor's do.
Its documents are held as the server sent them until the read's session ended, and their values are made then.
The agent readings are sessions, slow queries, table stats, index stats, storage and health, plus a plan reading (queryPlanner verbosity) and a collection profile that returns only field names, types and counts (`src/readings.ts`, `src/profile.ts`).
The MCP tool is `run_mongo_command`.

## Measured against a live server

`tests/live/agent-profile.ts` (`bun run live:agent-profile`) starts its own containers and checks the agent profile end to end: the admitted read user, each refused role, a server without authorization, the reader's refusals followed by the server's refusal of the same writes sent through the editor's path, the deadline and the kill, and the memory bound.
It runs `mongo:9.0.4@sha256:f90507905ce6e52e4a63d0ff8964fc254fa4d37ccbe56c56f4bc0186eb02edea`, the image `tests/fixtures/docker/compose.yml` pins.
With `--matrix` it adds `mongo:8.3.11@sha256:d731d77bfd7afd66bd487bdf627b5bf7ce4c3602ec461d635977021db529ebbc`, `mongo:7.0.43@sha256:1f995ad6fdb93244a1addab1b58f934a0bc2f5643c38e02f5e9d7f0c7d227a7b` and FerretDB 2.7.0 (`ghcr.io/ferretdb/ferretdb:2.7.0`, pinned by digest), which the agent profile refuses and the operations profile opens.
The test runner leaves `tests/live/` out; it is started by hand and needs Docker.
`tests/live/mongodb-large-result-live.ts` (`bun run live:large-result`) reads a million documents of about 230 bytes and one document of 700,000 small ones, and runs on `mongo:8.0` unless `LIBREDB_LIVE_MONGO_IMAGE` names another.
CI also runs it under Node on an old space of 96 MiB, which a million documents held at once do not fit; the process grew by up to 252 MiB there (measured on 2026-12-29).
The `buildInfo` and `connectionStatus` replies the read role's action list was measured from are recorded under `tests/fixtures/` (MongoDB 9.0.4, 8.3.11 and 7.0.43, and FerretDB 2.7.0's `buildInfo`).
The manifest's `compatibility` lists MongoDB 9.0.4, 8.3.11 and 7.0.43, Percona Server for MongoDB 9.0.9-2 and 8.0.40-17, and FerretDB 2.7.0, which advertises the MongoDB 7.0.77 wire and signs in with its PostgreSQL backend's credentials.

## Security

- The agent profile leaves a record by design: every verified open is one authorization failure in the server's log, the refused probe delete.
- Every agent client names itself `libredb-studio-agent` to the server (`appName`), and the agent's commands, the open's three checks included, carry the comment `libredb-studio-agent`, so they can be told apart in the server's log and profiler.
- The reader is the agent's grammar, not the boundary: a command it admits can still be refused by the server, and that refusal is what stops a write.
- Kubernetes discovery: the manifest's `resourceDiscovery` row reserves the Secrets a `MongoDBCommunity` resource names for its TLS certificate, CA and agent certificate, and the operator's Secret name suffixes it lists, so Studio's discovery never reads them.
  A Secret named by any other spec field, such as a user's `passwordSecretRef`, is not reserved.
- A discovered connection is built from the Secret's username and password and the first host of its standard connection string, and every host of that string must be a pod of the resource under its Service; an SRV string, another username, a host outside the Service and an invalid port are refused.
  The string's options never reach the driver.
- The driver then follows the replica set members the server advertises, by the names the server gives, rather than the hosts it was handed (`tests/integration/fully-qualified-host.test.ts`).
  So whoever can edit a MongoDB resource's namespace can steer the connection to another host; limit Studio's egress with a NetworkPolicy, or discover MongoDB only in namespaces whose editors are trusted with that.
- A discovered connection's TLS follows the resource's `/spec/security/tls/enabled` (the row's `tlsField`): with it off, the connection is not encrypted.
