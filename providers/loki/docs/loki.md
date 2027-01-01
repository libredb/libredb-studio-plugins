# Grafana Loki

`@libredb/provider-loki` reads the logs of Grafana Loki with LogQL, over Loki's HTTP API.
The package has been run against Loki 3.0.0 and 3.7.11, each as one process, and what this document says of the server was measured there.

## Connection fields

| Key | What it does |
|---|---|
| `host` | Loki, or the gateway in front of it; the dialog splits a pasted `https://` address into its parts. |
| `port` | Default `3100`. |
| `tenant` | Sent as `X-Scope-OrgID`. Leave it empty where the server has no tenants or the sign-in decides it. Several are joined with `\|`, where the server allows that. |
| `user` | For a gateway with a user name; it needs a password. |
| `password` | The password of that user, or without `user` a bearer token. |
| `apiPath` | What stands before `/loki/api/v1` in the address of a gateway, such as `/logs`. |
| `allowInsecureAuth` | Sends the password or token without TLS to a host that is not this machine. |

A password or token crosses the network without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
The certificate is checked against the host it is for, through an SSH tunnel too.
The tenant belongs to the connection and cannot be written in the editor.

Loki itself has no users: what a connection may read is decided by the tenant, and by a gateway where there is one.
An unknown tenant is answered as one without a line, so Test Connection says to check Tenant where the server shows no label.

### Grafana Cloud

- Host: the address on the Loki details page, without its path.
- Port: 443, with an SSL mode that checks the certificate.
- User: the number that page shows as User.
- Password or token: an access policy token with `logs:read`.
- Tenant: empty.

This follows Grafana's public documentation and was not tried against the service.

## The first line

The time range stands in the first line of the text, as a comment of LogQL, so the same text runs in Grafana:

```
# since=6h limit=500
{app="shop", env="prod"} |= "timeout" | json | ms > 100
```

The first line that is not blank is read as the range where it starts with `#` and its first word has the form `name=`.

| Name | Value | Without it |
|---|---|---|
| `since` | a duration such as `90s`, `6h`, `1h30m` or `7d`, at most 3,650 days | the last hour, for lines |
| `from`, `to` | a time with its zone, such as `2027-01-01T08:00:00Z`, up to nine digits after the second, and after the first ten seconds of 1970 | `to` is now |
| `limit` | a whole number from 1 to 1,000,000 | every line of the range, page by page |
| `direction` | `backward`, the newest line first, or `forward` | `backward` |
| `step` | a duration, for a metric query | the 250th part of the range, at least a second |

`from` is inside the range, as far as the server answers the lines at it, and `to` is not.
An unknown name, a name given twice, a wrong value, a blank before the first `=`, and `since` beside `from` are refused before anything is sent.
A query of lines without a range reads the last hour and says so, and an empty result names the range that was read.
A server with `max_query_lookback` answers nothing older than that setting allows, and its answer does not say so.

## Lines

A query whose first sign, behind comments and `(`, is `{` reads lines.

- `time` is ISO text in UTC with all nine digits of the nanosecond.
- `line` is the text as Loki holds it: colours, tabs and line breaks stay, and bytes that are no text were replaced when the line was sent.
- Each label is a column: those of the stream, those sent beside the line, and those a parser such as `| json` took out of it, by name.
  Loki gives a label that is there twice a second name that ends in `_extracted`.
- Lines of one stream that `line_format` makes equal at one nanosecond are answered by the server as one.
- A label called `time` or `line` is shown as `time (2)` or `line (2)`.
- A line without a label has no cell for it; Studio's grid shows `NULL` there.

"Load more" goes on where the page stopped, also where many lines share one nanosecond.
The range is fixed when the query is run, so a later page does not move with the clock.
A line that arrives late, with a time the pages have passed already, is not seen.
A connection holds the place by the text of the query.
Where the same text was run again over another range, as in a second tab, "Load more" goes on in the newest run, and each of its pages says so.
With `limit` the result says when more lines match.
One request asks for at most 5,000 lines, or fewer where the server allows fewer.
Where one nanosecond alone fills that, the result says that some lines may be missing there, and goes on behind it.
On a server before 3.7, and where the version is not known, each answer of several streams that is full is asked for once more up to its last line, so that no line between its first and its last is missing.

## Metric queries

Every other query is a metric query, such as `sum by (app) (rate({env="prod"}[5m]))`.

- Without `since`, `from` and `step` it is one instant, at `to` or now: a row for each series, with `time`, its labels and `value`.
- With one of them it is read over the range: a row for each instant and a column for each series, which is what a chart takes.
  Without `since` and `from` that range is the last hour.
- `limit` bounds the rows.
- A value is a number; `NaN`, `+Inf` and `-Inf` are texts.

## What it supports

- The tree: the labels of the last 24 hours, and under each its values, at most 10,000 of each; a label with more values says how many there are.
  The columns of a value are `time`, `line`, its labels, and the fields Loki detected in a sample of its lines.
- The source of a value: its streams, the first 200 of them with their labels, and its detected fields, as JSON.
- A click opens a query over the last 24 hours, and the generated query adds a filter to write a text into.
- Health, and an overview with the number of labels, the server's estimate of their values, and the limits Loki 3.7 publishes for a tenant.
  A label whose values are all numbers or ids is not in that estimate.
  How long the server runs and how much it stores are not published for a tenant, so they are not shown.
- Cancel ends the request.
  A query of lines stops on the server with it.
  A metric query goes on there until it is done or the server's `query_timeout` ends it.

The package sends, changes and deletes nothing: every request is a GET to one of nine addresses that read.
Agent mode and MCP are closed.

## Limits

- The text may hold 131,071 bytes, the most Loki reads.
  It is sent in the address, and a gateway may take less: nginx takes about 8 KiB unless it is configured otherwise.
- An answer may hold 32 MiB and 1,000,000 values, and the answers to one call of the tree or the overview 64 MiB together.
- Loki answers at most about 4 MiB of lines at once and takes many seconds to refuse more.
  The package asks for 100 lines first and then for at most 127 at once, or for fewer where the lines are long.
  Where a part is too large it asks again for a tenth of the lines and keeps to that for the rest of the read, so a query over very long lines may take half a minute to begin.
  On a server before 3.7, and where the version is not known, a read of all rows at once asks for up to 1,000 lines at a time, and may end with its time where many lines of more than about 4 KB follow short ones; the pages of the same query load.
  Lines at one single time that hold more than 4 MiB together end the read there.
- A server that allows a range shorter than 24 hours refuses what the tree asks for.
  Test Connection says so, and the editor works with a shorter range.
- A result of lines holds at most 1,000 columns; `| keep level, msg` keeps the labels to read.
- A table over a range holds at most 1,000 series and 250,000 cells; the result says how many series were left out.
- All values of a label at once are described for the first 200 by name.
- A message of the server is shown to its first 2,000 characters, and not at all where it is longer than 65,536.
- A query may take 60 seconds and another request 30, less where the connection's statement timeout says so, and 4 are open at once.
- For "Load more" a connection holds its place in at most 4 results; one it no longer holds is run again.

## Measured against live servers

`bun run live:loki` starts the two images the manifest names as tested, one after the other, each with a second server whose limits are low and a gateway with a sign-in and a path of its own.
It fills them and checks the built bundle under Bun and under Node.js, and its `--capture` option writes the answers the tests replay.
It also compares the lines and the streams before and after everything the package does.
Not measured: a Loki of several processes, Loki 2.x, and Grafana Cloud.

## Security notes

- The password or token is sent with every request, so it needs TLS.
- A token, and the Basic form of a password, are kept out of everything that is shown: an answer that repeats one is refused.
  A password of its own is looked for in answers from 12 characters on, because a shorter word may stand in any line; in a message of the server it is always taken out.
  It is looked for as it is and as the server writes it in JSON, where `&`, `<` and `>` stand by their number.
- A redirect is refused, so a request goes to the configured host alone.
- The text of the editor is the value of one parameter, and the name of a label in an address is held to letters, digits and underscores.
- A line of a log is shown as it is, and can hold personal data.
