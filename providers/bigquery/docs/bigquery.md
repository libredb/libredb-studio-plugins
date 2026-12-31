# BigQuery

`@libredb/provider-bigquery` connects LibreDB Studio to Google BigQuery: GoogleSQL jobs over BigQuery's REST API v2 at `bigquery.googleapis.com`, signed in with Google credentials and no Google SDK.
The engine's full declaration is the manifest, `libredb-provider.json`.

## Connection

The fields are `database` (the project id, required), `schema` (an optional default dataset), `location` (an optional job location) and `password` (the credential).
The project id is a letter followed by at most 200 letters, digits, colons, dots or hyphens; any other is refused by name (`src/credential-policy.ts`).
There is no TLS mode to choose: every request goes over HTTPS with the certificate checked against the host.
An SSH tunnel is refused by name, because the provider reaches several Google hosts.

The open lists the project's datasets to choose the job location: the default dataset's location, else the one most datasets share, unless `location` names one.
It then runs `SELECT 1` there, so a wrong credential or project fails on connect.
Every later job runs in that location, with the default dataset, under the statement timeout the open was handed (60 seconds where none is handed).

`BIGQUERY_EMULATOR_HOST`, read from the server's environment, sends every request to that emulator instead, over http unless the value names https; no token is minted and no credential is sent while it is set.

## Sign-in

The password field holds the credential.
The package reads four kinds (`src/google-credentials.ts`, `src/credential-policy.ts`):

| Kind | What it is | Where it may come from |
| :--- | :--- | :--- |
| Service-account key JSON | `"type": "service_account"`, with `client_email` and a PKCS #8 `private_key` | Any connection |
| Authorized-user JSON | `"type": "authorized_user"`, gcloud's application default credentials, with an optional `quota_project_id` | Any connection |
| Access token | A bearer token (`ya29.` and its relatives), used as is and never refreshed | Any connection |
| External-account JSON | `"type": "external_account"`, Workload Identity Federation | A server-written connection only |

A server-written connection is one Studio's host opens as managed and not as a row of a seed file read in literal mode (`SEED_LITERAL_VALUES`).
An empty password field signs in as the server's own Google identity, on a server-written connection only and only when `BIGQUERY_SERVER_CREDENTIALS` is exactly `true`.
That identity is read in Application Default Credentials order: the file `GOOGLE_APPLICATION_CREDENTIALS` names, then gcloud's well-known file under `HOME` (or `APPDATA` on Windows), then the metadata server at `GCE_METADATA_HOST` or `metadata.google.internal`.
A file the variable names that cannot be read is an error, never a step on.

## External-account credentials

An external-account JSON is accepted only on a server-written connection.
On a connection typed in the browser, or a literal-mode seed row, it is refused before any of its other fields is read and before any request.
It is never read as the server's own credentials file.
It needs no `BIGQUERY_SERVER_CREDENTIALS` opt-in, so a governed connection can carry it.

The accepted config (`src/external-account.ts`):

```json
{
  "type": "external_account",
  "audience": "//iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>",
  "subject_token_type": "urn:ietf:params:oauth:token-type:jwt",
  "token_url": "https://sts.googleapis.com/v1/token",
  "credential_source": {
    "url": "https://tokens.example/subject",
    "headers": { "x-pool": "acme" },
    "format": { "type": "json", "subject_token_field_name": "id_token" }
  }
}
```

`subject_token_type` may also be `urn:ietf:params:oauth:token-type:id_token`.
`headers` and `format` are optional; without `format` the whole answer body is the subject token.
`universe_domain` may be present as `googleapis.com`, and `token_info_url` as `https://sts.googleapis.com/v1/introspect`.

On each refresh the package fetches the subject token with one GET to `credential_source.url` and posts it to Google's STS for the BigQuery scope.
The GET carries the URL's query as written and the configured headers, an `authorization` header among them for a token service that asks for its own credential; the STS request carries none of them.
The STS token is refreshed 60 seconds before it ends; the subject token is fetched again for each refresh and never kept.
A redirect from either is refused and never followed.

Refused, each by name and before any request:

- any field the package does not read, `service_account_impersonation_url` among them;
- a workforce pool audience, or any audience not of the form above;
- a `token_url` other than Google's STS URL;
- a `credential_source` with a `file`, an `executable` or a cloud metadata source;
- a subject URL that is not http or https, carries a user, a password or a fragment, or is longer than 2048 characters;
- a subject URL over plain http, unless its host is this machine (`localhost`, `127.0.0.0/8` or `::1`);
- a header that frames the request or governs the connection (`host`, `connection`, `keep-alive`, `transfer-encoding`, `accept-encoding`, `te`, `trailer`, `upgrade`, `expect`, and every `content-` and `proxy-` name), a header name repeated in another letter case, or a value that is not visible ASCII of at most 1024 bytes.

Refused after the requests: a subject answer that is not a 200 or holds no token, and an STS answer without a usable `expires_in`.
No refusal quotes the subject token, a header value or the subject endpoint's answer.

## What it supports

BigQuery is not read-only: the manifest states `writeReach` open on every write path, and the editor sends DDL and DML as jobs.
A statement runs as one job, and its result is read page by page as Studio asks for its rows (below); a DML answer is its affected-row count.
A note gives the bytes processed and billed, and whether the cache answered.
A `CREATE`, `DROP`, `ALTER` or `TRUNCATE` drops the session's cached catalog.

The plan is a dry run (explain format `bigquery-dryrun`): the statement is sent as a dry-run job, which validates it and reports the bytes it would process without running or billing anything (`src/plan.ts`).
A job whose wait fails or is stopped after the job was created is cancelled on the server with `jobs.cancel` (`src/transport.ts`).

The object tree lists datasets, and in each its tables, views and materialized views with their columns.
The monitoring panels are the overview, performance, slow queries, active sessions, tables and storage, each read from the region's `INFORMATION_SCHEMA.JOBS_BY_PROJECT` or `TABLE_STORAGE` in the job location; a session with no location reads nothing.
The manifest states `mcp.exposable`, and the agent credential form is a service-account key.

## How a result is read

`execute` answers once the job is complete and its first page came, with the result's row count (`totalRows`) and its note.
A page after it is asked for only when every row of the one before was taken (`src/transport.ts`), so the package itself puts no bound on the number of rows; how many are shown or exported is Studio's to say.
The first page is asked for with 10,000 rows, and each later one with as many as take about 4 MiB at what the page before weighed, 100,000 at most.

Google limits an answer to about 10 MB, but for one row that is larger by itself, and counts the values for that and not their JSON, which is larger where they are small.
A page is read from its connection at once and waits as the bytes that came, 12 MiB of them at most, and rows are made of 64 KiB of it at a time (`src/answer-page.ts`).
Of a page that is larger, the rows that are whole in those 12 MiB are kept, and the row after them is let go of.
Once that row is asked for, and Studio made room for it where it is a large one, the package asks for the same page again, by its job, its location and its page token, and skips the rows it answered already.
So a page with a large row, or with 10,000 rows of a hundred numbers and more, is transferred twice, and more often where it holds several large rows; in return no result that waits holds a connection, of which a session has eight, or more than 12 MiB.
Each request for a page has the statement's time limit for itself, and the time a result waits counts against none.
The first page is read to its end even so, because the bytes billed stand behind its rows and `jobs.query` alone says them; `getQueryResults` does not.

A row of about 1 MiB or more is announced to Studio before it is made, so that Studio makes room for it.
One row may take 32 MiB as BigQuery sends it and hold 1,000,000 values, arrays and records, each of which is a JSON object of its own there.
A larger one is refused with what to select instead: fewer columns, `SUBSTR` of a long value, a part of an array with `UNNEST`, or the column as text with `TO_JSON_STRING`.
Where only a later page says the bytes processed, the note comes with the end of the result.

A result that is closed, a statement that is cancelled and a session that is closed while rows wait send no further request.
A page token that BigQuery no longer takes, as of a result that expired after 24 hours, fails in BigQuery's words.
An answer that is no JSON object, an error with status 200 and an object that is no page are failures, and never an empty result or the end of one.
A result that ends with fewer rows than BigQuery counted (`totalRows`) is a failure that says how many of how many came.
More rows than that are all answered, since none is missing.

What the package reads for itself, the catalog, the panels and the dry run, is read whole, at most 32 MiB and 1,000,000 values in one answer.

Measured on Node.js 24 against a scripted server that answers pages of 10 MB, the growth of the process while all rows are read and dropped, and the wait for the answer, the median of three runs:

| Result | Before | After |
| :--- | :--- | :--- |
| 100,000 rows of 100 bytes | 134 MiB, 177 ms | 35 MiB, 12 ms |
| 100,000 rows of 1 KB | 352 MiB, 489 ms | 55 MiB, 44 ms |
| 100,000 rows of 2 KB | 454 MiB, 716 ms | 81 MiB, 39 ms |
| Ten results of 100,000 rows of 1 KB that wait | 1,777 MiB, 2,329 ms | 124 MiB, 61 ms |
| One row of 30 MB | 74 MiB, 112 ms | 171 MiB, 93 ms |

## What it refuses

Bound parameters, a page offset, a transaction, a running statement's cancel by its run id, object source, maintenance and the indexes panel are not offered.
The migration DDL declines primary keys (BigQuery accepts only `PRIMARY KEY (...) NOT ENFORCED`), foreign keys, index DDL and column type changes, each with a comment naming why.

## Measured against a live server

`tests/live/bigquery-evidence.ts` recorded the captures under `tests/fixtures/bigquery/2026-10-13-eu/` from the BigQuery REST API v2 on 2026-10-13, in the EU multi-region and europe-west3; `tests/integration/bigquery-provider.test.ts` replays them.
BigQuery is a service with no version of its own, so the manifest's `compatibility` names the API, `v2`, and the date.
`tests/fixtures/bigquery/README.md` lists each scenario and the scrub.
`tests/live/bigquery-federation-live-check.ts` is a hand-run check of an external-account credential against real Google; no result of it is recorded in the package.

## Security

- The server's own Google identity is used only on a server-written connection, and only when `BIGQUERY_SERVER_CREDENTIALS` is exactly `true` (`src/server-identity-gate.ts`).
- A connection accepts only the four kinds above.
- The token endpoint (`https://oauth2.googleapis.com/token`) and the metadata path are constants; every URL a service-account or authorized-user JSON carries, `token_uri` included, is dropped.
- A service-account key's `private_key_id` is sent as the assertion's `kid`, and an authorized user's `quota_project_id`, held to the project id rule, is sent as `x-goog-user-project`.
- Every request to a credential endpoint uses one socket, checks TLS against the host and refuses a `101` answer (`src/auth-lanes.ts`).
- Each connection holds its own token cache.
- No refusal carries a key, a token, a refresh token, a client secret or a key id: a server's text that holds a form of one is withheld whole, before it is cut to 300 characters, or an error message of the API to 2,000 (`src/server-text.ts`).
- A message of the server longer than 65,536 characters is left out, and a sentence that says so stands in its place.
- The package reads only the environment variables its manifest declares: `BIGQUERY_SERVER_CREDENTIALS`, `BIGQUERY_EMULATOR_HOST`, `GOOGLE_APPLICATION_CREDENTIALS`, `GCE_METADATA_HOST`, `HOME` and `APPDATA`.
- Every socket, to the API, an emulator or a credential endpoint, dials through the socket egress service Studio's host passes on each call, and a call without it is refused by name (`src/egress.ts`); the metadata server alone dials through the metadata egress service, which the manifest's grant says Studio hands only to an operator-seeded connection whose operator set `BIGQUERY_SERVER_CREDENTIALS=true`.
