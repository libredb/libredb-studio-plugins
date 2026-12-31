# Prometheus

`@libredb/provider-prometheus` connects LibreDB Studio to a Prometheus server, or a server that answers the Prometheus HTTP API such as VictoriaMetrics, over that API with PromQL, through the SDK's text transport and no driver.
It reads only: every request goes to one closed table of read paths (`PATHS` in `src/http-transport.ts`), the instant query its one POST, and it has no object edit, maintenance operation or transaction.

## Connection fields

| Label | Key | What it does |
|---|---|---|
| Host | `host` | Required: the server's name or address. |
| Port | `port` | 9090 by default, for either scheme. |
| User | `user` | With a password, sent as HTTP Basic; alone, as Basic with an empty password. A user holding a colon is refused. |
| Password or token | `password` | With a user, the Basic password; with User empty, sent as `Bearer <token>`, which then may hold only letters, digits and `- . _ ~ + /`, with `=` only at the end. |

A credential is sent exactly as entered, never trimmed, and one holding a character that would break the header is refused naming the field, never the value (`authorizationFor` in `src/http-transport.ts`).
The SSL modes are `disable` (plain HTTP), `require` (TLS without verifying the certificate), `verify-system`, `verify-ca` and `verify-full`; a CA, client certificate and key are carried when the panel holds them (`src/connection-options.ts`).
A `rejectUnauthorized` stored with the connection's TLS settings overrides the mode: `false` turns the certificate check off in every `verify-` mode, and `true` turns it on under `require` (`src/connection-options.ts`).
An SSH tunnel is offered: the package dials the tunnel's local end, and checks the certificate against the far end.
The open makes one read, the build information, which proves the server answers the API at this address with this credential.

## What it supports

- The console sends the editor's text unchanged as the expression of one instant query, as a form body so the expression is not in a URL, evaluated at the server's own now; a range vector or a subquery inside the expression covers a window.
  A time is shown as an ISO-8601 UTC string, a finite value as a number, NaN and the infinities as the engine's text, and a native histogram as the object the engine sent (`src/results.ts`).
- The tree lists six kinds, each in its own flat folder: metrics, rule groups, recording rules, alerting rules, scrape pools and targets (`src/objects.ts`); the metric listing reads the last hour and lists at most 2,000 names.
- A tree click writes the metric's selector, and Generate Query writes the selector with two range forms as `#` comments (`src/generators.ts`); a name that is not a plain identifier, or that the lexer reads as a keyword or a number, is written as a `__name__` matcher (`src/promql.ts`).
- Monitoring offers the overview, the Tables panel (the 50 metrics with the most head series) and the storage panel (`src/monitoring.ts`).
  Health reads `/-/healthy` (and `/health` only when that answers 404) and `/-/ready`, then the build information.
- A run can be cancelled by its run id, and the server stops evaluating once the request is aborted.
- Agent mode reads with one PromQL expression per read, in the `promql` language, evaluated as the console evaluates it (`src/agent-statement.ts`).
  On an agent session the server's flags are withheld, every URL a target, rule, alert or series label carries keeps only its scheme, host, port and path, and every `__param_<name>` label is withheld (`src/agent-projection.ts`).
- MCP offers the connection to the metadata tools only: the manifest's `mcp` grants no statement read, since Prometheus has no principal that narrows a read.

The manifest's `compatibility` lists Prometheus 3.13.3 and VictoriaMetrics 1.152.0, with VictoriaMetrics' differences as its notes: the Overview and Storage tabs and the scrape pool count fail, a rule folder is empty on a single node, and a string expression returns no rows, among others.

## What it refuses

- Every path outside `PATHS`; no request is built any other way.
- In agent mode, a text that is not one PromQL expression, read by a lexer that mirrors the v3.13.3 lexer's top level: a character its table has no row for, a dashboard variable such as `$__range`, a request parameter written into the text (`up&time=0`), and a JSON request are each refused before anything is sent.
  No time, range, step, limit or other parameter can be written by the model.
- A redirect: every 3xx is refused, naming the status and only the Location origin (`src/send.ts`).
- An answer under a content encoding other than identity, an answer past 32 MiB, a 101, and a body that is not the API's envelope, which is never parsed or quoted.
- A TLS failure is reported and never retried over plain HTTP.

A query keeps at most 500 series, a matrix at most 250,000 cells, and a result at most 16 MiB as sent; a connection runs at most four queries at once and queues the rest, and a session keeps at most four sockets.

A query's answer is read series by series as it comes (`src/http-transport.ts`, `src/kept-series.ts`).
Of the series a result does not show, only what its notices and column names state is kept: how many there are, their points, their label names and the size of the whole grid.
One series is read whole before the next, so an answer that is one long series still stands in memory as text while it comes, up to 32 MiB of it.
Every other read, of the metric names, series, metadata, rules and targets, takes its answer whole, up to the same 32 MiB.

## Measured against a live server

The first two live runs start their own server through a `run.sh` beside their capture, by hand, and the package's unit tests replay the captures.
The third starts its own server too, and CI runs it (`.github/workflows/live-checks.yml`).

- `tests/live/prometheus-write-reach.ts` (through `tests/fixtures/prometheus/v3.13.3/write-reach/run.sh`, recorded 2026-11-03) ran against `prom/prometheus@sha256:6976aa8a60fec930796ce5772b8d12da7a318a5daa8d40d69c5c7819a05eeed7`, Prometheus 3.13.3 with the admin API, the remote-write receiver and the lifecycle endpoints on.
  Every surface on a read-only connection and on the agent's sessions left the TSDB head's series count at 4, while one remote write sent by the script, not by the package, raised it to 5.
- `tests/live/prometheus-agent-boundary.ts` (through `tests/fixtures/prometheus/v3.13.3/agent-boundary/run.sh`, recorded 2026-10-31) ran against the same Prometheus image and `victoriametrics/victoria-metrics@sha256:86ca5fdb6d87d56ba047b044039019ba2bd9042b36e35f6ea34e437b6c825cef`.
  Every request the package sent on the agent's sessions was a GET of a read path or the one instant query, its reads left the server's state unchanged, and the targets it showed carried no userinfo, query string or scrape parameter.
  The admin, remote-write and lifecycle requests the script sent raw were taken by the server, which is why the closed path table, not the server, is the boundary.
- `tests/live/prometheus-large-result.ts` (`bun run live:large-result`, run 2026-12-30 under Bun and under Node with an old space of 96 MiB) ran against the same Prometheus image.
  It reads 1, 6 and 13 hours of 500 series and one series of a million samples, and checks the rows, the notices with their numbers and how far the process grew: at most 62 MiB under Bun and 82 MiB under Node in that run.

`tests/fixtures/prometheus/README.md` records the answers and measurements, captured 2026-09-23, that the package's other tests and constants rest on.

## Security notes

- The package has no plain-HTTP rule of its own: under `disable` the credential travels unencrypted to whatever host the connection names, so use a `verify-` mode wherever the server offers TLS; under `require` it goes to a peer whose certificate is not checked.
- Prometheus has no principal that narrows a read, so the connection's credential reaches every series the server stores, agent mode included.
- Every socket is dialled through the egress service Studio hands each call, on an agent of its own, never the global agent or `fetch`, so no proxy variable carries a request (`src/send.ts`); which addresses that service refuses is Studio's, stated on its security page: https://github.com/libredb/libredb-studio/blob/main/docs/SECURITY_CONTROLS.md .
- Through an SSH tunnel the certificate is checked against the far end's host, never the local forward.
- An error sentence is built from a status, a code, an origin or a number, never from a header value or a response body.
- The concurrency bound keeps Studio's queries from taking every query slot the server's own rule evaluation needs.
