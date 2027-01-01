# Graylog

`@libredb/provider-graylog` reads the messages of Graylog with Graylog's own query language, over its HTTP API.
The package has been run against Graylog 6.0.14 with OpenSearch 2.15.0 and Graylog 7.2.3 with OpenSearch 3.8.0, each as one node, and what this document says of the server was measured there.

## Connection fields

| Key | What it does |
|---|---|
| `host` | Graylog, or the gateway in front of it; the dialog splits a pasted `https://` address into its parts. |
| `port` | Default `9000`. |
| `user` | A user of Graylog. Leave it empty to sign in with an access token. |
| `password` | The password of that user, or without `user` an access token. |
| `apiPath` | What stands before `/api/` in the address of a gateway, such as `/logs`. |
| `allowInsecureAuth` | Sends the password or token without TLS to a host that is not this machine. |

A password or token crosses the network without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
The certificate is checked against the host it is for, through an SSH tunnel too.

An access token is made in Graylog under the user's own tokens, and it also works where people sign in with single sign-on.
Graylog checks a password slowly on purpose and a token does not need that, so a token is answered faster.

What a connection may read is decided by the streams that are shared with its user.
A user who may read no stream has every query refused, and Test Connection says so.
The role "Reader" and the streams to read are enough.

## The lines at the top

The time range and everything else beside the query stand in the first line of the text:

```
# since=6h limit=500 streams=6b371bce449fd658c3ae41f6
source:shop AND level:3 AND NOT "health check"
```

Graylog's language has no comment, so the package takes the lines at the top that are blank or begin with `#` off before the rest is sent.
The first of them that holds a word is read as the range where its first word has the form `name=`; the others are comments.
A line that begins with `#` further down would be searched as words, so it is refused before anything is sent.

| Name | Value | Without it |
|---|---|---|
| `since` | a duration such as `90s`, `6h`, `1h30m` or `7d`, at most 3,650 days | the last hour |
| `from`, `to` | a time with its zone, such as `2027-01-01T08:00:00Z`, up to three digits after the second | `to` is now |
| `limit` | a whole number from 1 to 1,000,000 | every message of the range, page by page |
| `direction` | `backward`, the newest message first, or `forward` | `backward` |
| `streams` | up to 50 ids of streams, with commas between them | every stream the user may read |
| `groups` | up to 10 fields, with commas between them | no groups |
| `metrics` | up to 20 figures, with commas between them | `count`, where there are groups or steps |
| `step` | a whole number and one unit, such as `30s`, `5m`, `1h` or `1d` | no steps |

`from` is inside the range and `to` is not, to the millisecond.
An unknown name, a name given twice, a wrong value, a blank before the first `=`, and `since` beside `from` are refused before anything is sent.
A query without a range reads the last hour and says so, and an empty result names the range that was read.
With a range line and no query, every message of the range is read.
A filter on `timestamp` in the query itself counts too; Graylog reads a time there as `timestamp:["2026-12-20 23:00:00.000" TO "2026-12-20 23:30:00.000"]`.

## Messages

Without `groups`, `metrics` and `step` a query reads messages.

- `time` is the field `timestamp`, ISO text in UTC with its milliseconds.
- `line` is the field `message` as Graylog holds it: colours, tabs and line breaks stay, and blanks and control signs at either end were taken off when it was stored.
- Each other field is a column of its own, by name; those Graylog adds itself, such as `gl2_source_input`, `streams` and `_id`, come last.
- A field called `time` or `line` is shown as `time (2)` or `line (2)`.
- A message without a field has no cell for it; Studio's grid shows `NULL` there.
- A whole number that a double would round is shown as text with all its digits.
- A message that is stored in two index sets is shown twice and counted twice, as Graylog's own page does.

"Load more" goes on where the page stopped, also where many messages share one millisecond.
The range is fixed when the query is run, so a later page does not move with the clock.
A message that arrives late, with a time the pages have passed already, is not seen.
A message can be read once Graylog has written it to its storage, which took up to about two seconds here.
A connection holds the place by the text of the query.
Where the same text was run again over another range, as in a second tab, "Load more" goes on in the newest run, and each of its pages says so.
With `limit` the result says when more messages match.
A search of Graylog reaches 10,000 messages deep.
Where one millisecond alone holds more than that, the result says that some are missing there, and goes on behind it.

A program that asks the package for a result without pages, which Studio's editor does not do, gets at most 10,000 messages or 32 MiB, and is told so.

## Figures over groups

With `groups` or `metrics`, and no `step`, a query answers one table:

```
# since=24h groups=source,level metrics=count,avg:took_ms,percentile:took_ms:95 limit=20
NOT source:health
```

- A row is a group, the one with the most messages first, and a column is a field or a figure.
- The figures are `count`, and `card`, `min`, `max`, `avg`, `sum`, `sumofsquares`, `stddev`, `variance`, `latest` and `count` of a field as `avg:took_ms`, and `percentile:took_ms:95`.
- A group of messages without the field has no cell there, and a figure over a field that no message of the group has is left empty.
- `latest` is the value of the newest message that has the field, and a list where that one has several.
- A message whose field has several values is counted in the group of each of them.
- `limit` bounds the rows, and the result says how many groups there are.

The storage behind Graylog counts groups in each of its parts and joins the longest lists of them, so a list that is cut there holds estimates.
The package therefore asks for every group, up to 10,001, whatever `limit` says, and cuts the list itself.
With many figures it asks for fewer, so that one answer holds at most 32,000 values: 5 figures of one field leave room for some 4,500 groups, and 5 of a field each for some 2,900.
Where there are more groups than were asked for, the result says that figures can be too low and that a larger group can be missing.
OpenSearch's own documents call `card` and `percentile` estimates, which they are here too.

## Figures over time

With `step` a query answers a row for each step and a column for each group and figure, which is what a chart takes:

```
# since=7d step=1h groups=level
source:shop
```

- The 100 groups with the most messages are shown, or as many as `limit` says, at most 999 columns and 32,000 values.
- As many groups are asked for as make 10,000 rows with the steps of the range.
  Where as many came, the result says that figures can be too low; a longer step or a narrower query leaves room for all of them.
- OpenSearch counts at most 65,535 groups and steps for one request, in all of its parts together, and Graylog 7.2.3 ends such a search without a reason.
  A longer step, or a lower `limit`, makes fewer.
- Steps of a day and longer begin with the day of the account's time zone; the times are shown in UTC.
- The first step may begin before the range and the last one end behind it, and both count only what is inside it.
- A step without a message is 0 between the first and the last step of its group, and has no cell outside of them.

## Where a part of the storage does not answer

Graylog answers a search without an error where an index has lost a part, and the messages in it are missing from the answer.
So the package asks for the state of the storage with each page and each table, and says when it is red.
A user who may not read that state is told once that it is not known.
An index that an administrator closed is left out too, and the state stays green then.

## What it supports

- The tree: the streams the user may read, each with its fields and their types; a paused stream is marked.
  Graylog lists the fields of the indices a stream is stored in, so one may be listed that no message of the stream has.
- A click opens a query of the stream over the last 24 hours, and the generated query shows where a limit goes.
- Health, and an overview with the number of streams, the state of the storage, its shards without a place, and the messages of the last 24 hours.
  A figure the user may not read is left out.
- Cancel ends the request.
  The search may go on in Graylog for some seconds.

The package sends, changes and deletes nothing: every request goes to one of five addresses that read.
Agent mode and MCP are closed.

## Limits

- The query may hold 16,384 bytes.
- An answer may hold 32 MiB and 1,000,000 values, and the answers to one call of the tree or the overview 64 MiB together.
- Graylog keeps each answer in its memory for five minutes and longer.
  The package asks for 100 messages first and then for as many as make about 2 MiB, at most 500, so that many pages of short messages in a row take little of it.
  Large messages take more than their own size there, so narrow the query before you page far through them.
- The steps of a range may be 10,001, and a table of figures is asked for 32,000 values at most, with the numbers of messages and of values the package asks for beside them.
- A result of messages holds at most 1,000 columns.
- All streams at once are described for the first 50 by title, and the tree lists up to 10,000.
- A message of the server is shown to its first 2,000 characters, and not at all where it is longer than 65,536.
- A query may take 60 seconds and another request 30, less where the connection's statement timeout says so, and 4 are open at once.
- For "Load more" a connection holds its place in at most 4 results; one it no longer holds is run again.

## Measured against live servers

`bun run live:graylog` starts the two images the manifest names as tested, one after the other, each with its OpenSearch, its MongoDB and a gateway with a path of its own.
It fills them and checks the built bundle under Bun and under Node.js, and its `--capture` option writes the answers the tests replay.
It also compares the number of messages and of documents in Graylog's database before and after everything the package does, sets a limit on the range of a search, and takes a part of the storage away.
Not measured: several Graylog nodes, Graylog with its own Data Node, Graylog Enterprise and Graylog Cloud.

## Security notes

- The password or token is sent with every request, so it needs TLS.
- A token, and the Basic form of a password, are kept out of everything that is shown: an answer that repeats one is refused.
  A password of its own is looked for in answers from 12 characters on, because a shorter word may stand in any message; in a refusal of the server it is always taken out.
- A redirect is refused, so a request goes to the configured host alone.
- The text of the editor is the value of one member of a JSON document, and no name or value of the first line reaches an address.
- A message of a log is shown as it is, and can hold personal data.
