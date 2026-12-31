# Apache HBase

`@libredb/provider-hbase` reads and writes the cells of Apache HBase through its REST server, with one command in the editor in the words of the hbase shell.
The package has been run against HBase 2.5.16, 2.6.7 and 3.0.1.

## The REST server

HBase comes with a REST server that is started beside the cluster, with `bin/hbase rest start` or as a daemon with `bin/hbase-daemon.sh start rest`.
It listens on port 8080 unless `-p` or `hbase.rest.port` says otherwise.
Started with `-ro` it answers reads alone.
Studio speaks to this server and to no other part of HBase: the master, the region servers and ZooKeeper are not dialled, and no address that an answer names is.

HBase 2.5.9 is the first whose REST server takes a row in base64url, and the package does not open an older one.
The version that counts is that of the REST server.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The REST server, or the gateway in front of it; the dialog splits a pasted address into its parts. |
| `port` | Default `8080`. |
| `user`, `password` | A Basic sign-in, for a gateway that asks for one. Empty for the REST server itself. |
| `apiPath` | The path in front of every request, for a gateway that serves HBase under one, such as `/gateway/default/hbase`. |
| `allowInsecureAuth` | Sends the password without TLS to a host that is not this machine. |

A REST server that asks for Kerberos is not reached in this version.
A gateway with a user and a password in front of it is.
The password goes in a header, and without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
With an SSL mode the certificate is checked as the mode says; the authority of an own certificate is given under SSL / TLS.

## What it supports

- The tree: namespaces, and in each its tables.
  A table shows its row key, its column families, and the columns of its first rows, up to 200 of them.
  HBase declares no column inside a family, so the others are not known.
- The source of a table: its families with their settings, and its regions, up to 1,000, each with its first key, its last key and its server.
- "Load more" goes on where the result stopped, and Cancel ends a read.
- Health, and an overview with the version, the region servers, the regions, the requests these answered since they were opened, and the size of the store files.
- The largest tables, by the store files and the memory of their regions.
  HBase keeps no count of rows, so none is shown.
- Test Connection tells of region servers that are dead.

Agent mode and MCP are closed.
Creating, changing and dropping tables and namespaces is not offered.

## The commands

The editor takes one command at a time, over several lines where wanted.

| Command | What it answers |
|---|---|
| `scan '<table>'` | the cells of a table, by row |
| `get '<table>', '<row>'` | the cells of one row |
| `put '<table>', '<row>', '<family>:<qualifier>', '<value>'` | that the cell was written |
| `deleteall '<table>', '<row>'` | that the row was deleted |
| `deleteall '<table>', '<row>', '<column>'` | that the column was deleted, or the whole family where a family is named |
| `list` | the tables of every namespace |
| `list_namespace` | the namespaces |
| `list_namespace_tables '<namespace>'` | the tables of one |
| `describe '<table>'`, `desc '<table>'` | the families with their settings |

| Option | Of | What it does |
|---|---|---|
| `LIMIT => 10` | `scan` | the most rows of HBase, each with all of its cells |
| `STARTROW => 'a'` | `scan` | the first row, included |
| `STOPROW => 'b'` | `scan` | the row behind the last, not included |
| `ROWPREFIXFILTER => 'a'` | `scan` | the rows that begin with this, without `STARTROW` and `STOPROW` |
| `COLUMN => 'd:name'`, `COLUMNS => ['d:name', 'e']` | `scan`, `get` | these columns and families, at most 100 |
| `VERSIONS => 3` | `scan`, `get` | up to this many versions of each cell, at most 100 |
| `TIMERANGE => [1, 2]` | `scan`, `get` | the cells from the first time stamp to before the second |
| `TIMESTAMP => 1` | `scan`, `get` | the cells of one time stamp |

```
scan 'orders', {LIMIT => 10}
scan 'shop:orders', {ROWPREFIXFILTER => '2026-', COLUMNS => ['d:amount', 'e']}
get 'orders', "\x00\x01\xFF", 'd:amount'
put 'orders', 'r1', 'd:amount', '12'
deleteall 'orders', 'r1', 'd:amount'
```

Each line is a command of its own.

- A table is named with its namespace in front, as in `'shop:orders'`, except one of the namespace `default`.
- Names, keys and values stand between quotes.
  Between single quotes a backslash stands for itself, except in front of a quote or another backslash.
  Between double quotes `\xHH` is one byte, and `\n`, `\t`, `\r`, `\"`, `\\` and `\#` are what they are in the shell.
  `#{`, `#$` and `#@`, which Ruby would replace, are refused.
- A `put` takes a time stamp behind the value.
- The braces around the last options may be left out, and a `#` outside of quotes begins a comment.

Not offered: `delete`, `count`, `incr`, `append`, the options `FILTER` and `REVERSED` and the other options of the shell, converters behind a column such as `d:n:toInt`, and reads of `hbase:meta`, whose rows stand in an order of their own.
Each is refused before anything is sent, and the refusal says why.

## What the rows mean

One row of the grid is one cell of HBase: `row`, `column`, `timestamp`, `value` and `escaped`.
So `LIMIT => 1` of a row with many columns is many rows of the grid.

HBase stores bytes without a type, and nothing is guessed:

- Bytes that are plain text are shown as that text.
- Other bytes are shown in the double-quoted form of the hbase shell, such as `"\x00\x00\x00\x00\x00\x00\x00*"` for the number 42 in eight bytes.
  What stands there can be pasted into a command as it is.
- A value of more than 64 KiB that is no text is shown as base64, and the result says so.
- `escaped` names the parts of the row that are shown in another form than their own text, and is null where none is.
  It tells a text that begins with a quote from bytes in the quoted form.
- `timestamp` is a number, or its digits where a JavaScript number does not hold them.

## Writes

- `put` and `deleteall` ask for confirmation in Studio.
  A read-only connection refuses them before a request exists.
- A `deleteall` without a column takes every column and every version of the row, so Studio asks for the row to be typed.
  Where the row is no plain text, or is long, and where a whole family is deleted, the name of the connection is typed instead, below a sentence that says what is deleted.
- A `put` hides the value that was there.
  The table keeps as many older versions as the family's `VERSIONS` says.
- A deletion hides every version up to now.
  A cell with a time stamp in the future stays, and a `put` with a time stamp older than the deletion is not seen; HBase's documentation says that a major compaction ends this.
- `deleted` does not say that something was there, since HBase does not tell.
- Before a write the table is looked at: one that does not exist, has no such family or cannot be read, for example because it is disabled, is told and nothing is written.
- No request is sent a second time.
  One that ends without an answer, or with a refusal that is not in the words of HBase, says that it may have been carried out.
- Cancel does not take back a write that is out.
  The run waits up to 5 seconds for its answer and says whether it was carried out, was refused, or that this is not known.
  A write that is stopped before it was sent, also while its connection is still being made, is not sent and says that nothing was written.
- Studio writes to no table of the namespace `hbase`.

## How a scan is read

A scan is read in requests of at most 10,000 cells, and of at most 500 rows.
Each request goes on behind the last cell of the one before it, and the server keeps nothing between them.
So a row that stays is neither left out nor shown twice while others write and delete, and a row that is changed between two pages is shown as it is when its page is read.
With `VERSIONS` above 1, a cell written into a column at the border of two pages may be left out.

An answer may hold fewer cells than asked for, so a result is told as whole only where a further request found nothing, or where the row behind the last one of `LIMIT` was seen.

A start that is no text, such as a hashed key, is reached with filters that let the server go straight there.
A key and a column of many thousand characters may be too long for one address; the result then ends with a sentence that says so.

## Limits

- An answer may hold 32 MiB, 1,000,000 values and 16 levels.
  A scan whose cells are larger asks for fewer at once, down to one.
  The answers to one call of the tree, the panels or a list may hold 64 MiB together.
- The editor's text may hold 1 MiB, and a row's key 32,767 bytes.
  A `get` takes a key of up to 2,500 bytes, since its address holds the key more than once.
  HBase takes 10 MiB for a cell unless that was changed.
- An address may have 16,384 characters.
  Those of usual keys have fewer than 8,000, the most that many gateways take; one of a key of more than 1,000 bytes, or of many named columns, may have more.
  So a scan that goes on behind a key of a long text and bytes that are no text takes several requests to leave that text: 11 for a text of 104 characters and 129 for one of 1,204 on HBase 2.6.7, where a `get` took 2.
- The server has places of its own below a table, `regions` and all that begin with `multiget`.
  A row whose key is one of these words in base64url is written with the first letter escaped, and a gateway that takes the escape out again makes the server refuse the write.
- A request may take 30 seconds, or less where the connection's statement timeout says so.
  4 are open at once.
- For "Load more" a connection holds the last page of 4 results at most, and 8 MiB of memory.
- Describing every table of a namespace takes the first 200 by name, with their families alone.

## Measured against live servers

`bun run live:hbase` builds an image from Apache's release archive of each version, whose SHA-512 it checks, and runs the built bundle against it under Bun and under Node.js.
Its container holds a standalone HBase with three REST servers: one in the clear, one with TLS, and one started with `-ro`.
Its `--capture` option writes the answers the tests replay.

- 400 readings of a table of hostile keys, with starts, stops, columns, versions, times and limits drawn at random, answered on each version the cells that a plain read of the table holds: 188,732 cells.
  Half of the keys have 1 to 4 bytes, and the others begin with up to 1,800 characters of text.
- 46 keys that differ by little, or that mean something in an address, a filter or a text, were each written, read and deleted without a change to any of the others.
- A `put` and a `deleteall` were each stopped 24 times in each of four orders of abort and cancel, with 20 ms each way, and every one was told as it was on the server.
- Of 24 writes whose connection was cut at another moment each, none was sent twice, and each that the server had was told as carried out or possibly carried out.
- A `put` and a `deleteall` on a disabled table were refused within 0.3 seconds together.
- A row of 100,000 columns was read whole in 0.4 to 0.6 seconds, and its first 500 cells in less than 0.1.
- Cells of 9 MiB were read one by one.
- 1,000 rows were read in pages of 100, 20 times, beside a writer that adds and deletes rows between them: none was left out and none came twice.
- 300 random keys of 16 bytes were each written, read, scanned from and deleted through nginx 1.30.8 with a sign-in, a path and its own limits for an address.
  It takes a `get` of a binary key of 1,000 bytes and none of 1,800.

Not run: a cluster of several region servers, several REST servers behind one address, a gateway such as Apache Knox, Kerberos, and the hosted HBase of a cloud.
A sign-in and a path are held by a stand-in for a gateway in the tests.
What a user without rights is told is described after HBase's documentation.

## Security notes

- The commands and the requests are two closed tables, each of which says what writes; what is in neither is not sent.
- Keys, names and values travel as bytes in base64 or between the quotes of a filter that one module writes, so they stay data.
- No sentence of the package repeats a word of the command, or what a refusal of the server says: the first may be a value, and the second repeats names.
- The password is sent in its header alone, never in an address, and a redirect is not followed.
- With an SSL mode nothing is sent in the clear, also where the server speaks no TLS.
