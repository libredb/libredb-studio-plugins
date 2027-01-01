# VictoriaLogs

`@libredb/provider-victorialogs` reads the logs of VictoriaLogs with LogsQL, over the server's HTTP API.
The package has been run against VictoriaLogs 1.40.0 and 1.57.0, and what this document says of the server was measured there.
1.40.0 is the oldest version: an older server is refused when the connection opens, and the message says so.

## Connection fields

| Key | What it does |
|---|---|
| `host` | VictoriaLogs, the select node of a cluster, or the gateway in front; the dialog splits a pasted `https://` address into its parts. |
| `port` | Default `9428`. |
| `tenant` | An account, or an account and a project such as `7:2`, sent as `AccountID` and `ProjectID`. Leave it empty for the tenant `0:0`, or where the sign-in decides it. |
| `user` | For a server or a gateway with a user name; it needs a password. |
| `password` | The password of that user, or without `user` a bearer token. |
| `apiPath` | What stands before `/select/` in the address, such as `/logs`. |
| `allowInsecureAuth` | Sends the password or token without TLS to a host that is not this machine. |

A password or token crosses the network without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
The certificate is checked against the host it is for, through an SSH tunnel too.
The tenant belongs to the connection and cannot be written in the editor.
An unknown tenant is answered as one without a line, so Test Connection says to check Tenant where the server shows no stream field.

A gateway has to let `POST` through to the addresses under `/select/`.

## The first line

The time range stands in the first line of the text, as a comment of LogsQL, so the same text runs elsewhere too:

```
# since=6h limit=500
{app="shop", env="prod"} error ms:>100
```

The first line that is not blank is read as the range where it starts with `#` and its first word has the form `name=`.

| Name | Value | Without it |
|---|---|---|
| `since` | a duration such as `90s`, `6h`, `1h30m` or `7d`, at most 3,650 days | the query's own range, or the last hour |
| `from`, `to` | a time with its zone, such as `2027-01-01T08:00:00Z`, up to nine digits after the second | `to` is now |
| `limit` | a whole number from 1 to 1,000,000 | every line of the range, page by page |
| `direction` | `backward`, the newest line first, or `forward` | `backward` |
| `step` | a duration, which asks for a table over time | the query is run once |

`from` is inside the range and `to` is not.
An unknown name, a name given twice, a wrong value, a blank before the first `=`, and `since` beside `from` are refused before anything is sent.

A query may state its range itself, with a filter such as `_time:1h`.
Without a range in the first line that one is read as it stands, and where the first line states one too, a line has to be in both.
Where neither states a range, the last hour is read and the result says so.
An empty result names the range that was read.

## The three kinds of query

### Lines

A query is read as lines while each of its pipes keeps every line by itself and its `_time`: filters, and pipes such as `| fields _time, _msg, level`, `| extract`, `| format`, `| replace` or `| rename` of other fields.

- `time` is the line's `_time`, as ISO text in UTC with all nine digits of the nanosecond, and `line` is its `_msg`.
- Each other field is a column by its name, and the stream's own, `_stream` and `_stream_id`, come last.
- A field called `time` or `line` is shown as `time (2)` or `line (2)`.
- Each cell is the text the server holds, and a line without a field has no cell for it; Studio's grid shows `NULL` there.

"Load more" goes on where the page stopped, also where many lines share one nanosecond.
The range is fixed when the query is run, so a later page does not move with the clock, and `_time:1h` means the same hour on each page.
A query inside of the query, as in `app:in(error | fields app)`, reads that range on each page too.
A line that arrives late, with a time the pages have passed already, is not seen.
A connection holds the place by the text of the query.
Where the same text was run again over another range, as in a second tab, "Load more" goes on in the newest run, and each of its pages says so.
With `limit` the result says when more lines match.
One request asks for at most 10,000 lines.
Where one nanosecond alone fills that, the result says that some lines may be missing there, and goes on behind it.

### Rows

Every other query makes rows, such as one with `| stats`, `| uniq`, `| top`, `| sort`, `| limit`, or `| fields` without `_time`.
So does a query with the option `time_offset` or `ignore_global_time_filter`, one whose `| math` takes `now()` or `rand()`, and one with a pipe this package does not know.

- Rows come in one answer: at most 10,000 of them, 1,000 columns and 250,000 cells.
- Where there are more, the table is cut and says so.
  Which rows it holds is then the server's choice, unless the query sorts them.
- A column is numbers where each of its values is one that keeps its digits as a number, and text otherwise.
- An empty field is left out, and a row without any field is not shown.

### A table over time

With `step` in the first line, a query that ends in `| stats` is worked out for each step of the range: a row for each step and a column for each series, which is what a chart takes.

```
# since=6h step=5m
{env="prod"} | stats by (app) count() lines
```

- A step in which a series has no line has no cell for it.
- `limit` bounds the rows, and a table holds at most 1,000 columns and 250,000 cells; the result says how many series were left out.

## What it supports

- The tree: the stream fields of the last 24 hours, and under each its values with their number of lines.
  It lists at most 10,000 values of a field and says when there are more; which ones it lists is then the server's choice.
  The columns of a value are the fields its lines have.
- The source of a value: its streams, the first 200 of them, and the fields of its lines with the number of lines that have each, as JSON.
- A click opens a query over the last 24 hours, and the generated query says how to go on from it.
- Health, and an overview with the numbers of stream fields, lines and streams of the last 24 hours.
  How long the server runs and how much it stores are not published for a tenant, so they are not shown.
- Cancel ends the request at once.
  The server ends its own work when it next looks, which took some seconds for a heavy pipe over very long lines.

The package sends, changes and deletes nothing.
It asks with `POST` and a form, because a query may be longer than an address, and because an address ends up in a gateway's log.
That nothing is written is shown by the closed table of addresses it may ask, all of them under `/select/`, and by the live check, which compares the lines and the streams before and after.
Agent mode and MCP are closed.

## A cluster

Where a storage node does not answer, the server refuses a query, and the package says that part of the storage is gone.
A query can allow an answer without it, with `options(allow_partial_response=true)` in front.
Then each page says that lines may be missing where the server tells so, which 1.57.0 does; 1.40.0 does not tell, and the page says that.
The tree, the overview and health never take such an answer; the connection still opens.

## Limits

- The text may hold 131,072 bytes.
  VictoriaLogs 1.57.0 takes 16,384 unless it is configured otherwise, with what the package adds, and the message names the server's number.
- An answer may hold 32 MiB and 1,000,000 values.
  A page of long lines is read in several requests: 501 lines of 200 KB took 14.
  Where a request needs more memory than the server has for it, the package asks again for a tenth of the lines.
- A server that allows a range shorter than 24 hours refuses what the tree asks for.
  Test Connection says so, and the editor works with a shorter range.
- A result of lines holds at most 1,000 columns; `| fields _time, _msg, level` keeps the ones to read.
- All values of a stream field at once are described for the first 200 by name, with the stream fields alone as their columns.
- A message of the server is shown whole up to 600 characters.
  Of a longer one, which repeats a long query, its first 200 are shown and the last 380, or the 380 up to the place where the server stopped reading.
  One longer than 65,536 characters is not shown.
- A query may take 60 seconds and another request 30, less where the connection's statement timeout or the server's own limit says so, and 4 are open at once.
- For "Load more" a connection holds its place in at most 4 results; one it no longer holds is run again.

## Measured against live servers

`bun run live:victorialogs` starts the two images the manifest names as tested, one after the other, each with a second server whose limits are low, a cluster of a select node and two storage nodes, and a gateway with a sign-in and a path of its own.
It fills them and checks the built bundle under Bun and under Node.js, and its `--capture` option writes the answers the tests replay.
It stops a storage node while a result is read.
Not measured: vmauth, a hosted VictoriaLogs, and a cluster whose nodes have different versions.

## Security notes

- The password or token is sent with every request, so it needs TLS.
- A token, and the Basic form of a password, are kept out of everything that is shown: an answer that repeats one is refused.
  A password of its own is looked for in answers from 12 characters on, because a shorter word may stand in any line; in a message of the server it is always taken out.
  It is looked for as it is, as the server writes it in JSON, as it stands inside `_stream`, and as both stand in a field that `| pack_json` or `| pack_logfmt` writes.
- A redirect is refused, so a request goes to the configured host alone.
- The text of the editor is the value of one field of the form, and what the package adds to it stands in a line of its own.
- A message of the server is shown in its own words, which can hold an address inside its network, and repeats the query with what the package adds to it.
- A line of a log is shown as it is, and can hold personal data.
