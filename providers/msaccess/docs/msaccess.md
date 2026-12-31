# Microsoft Access

`@libredb/provider-msaccess` reads the tables of a Microsoft Access file, `.accdb` or `.mdb`, of Access 97 to 2019.
It only reads: the file is opened for reading alone, and Access itself is not needed.

## Connection fields

| Key | What it does |
|---|---|
| `database` | The path of the file on the Studio server. Studio admits the path before the package sees it, and lets only an administrator open one. |
| `password` | The database password, for a file that asks for one in Access. Leave it empty otherwise. |

The file has to be on the Studio server; where Studio runs in a container, it has to be inside it, for example on a volume.
A wrong password, a missing one and one for a file that has none are each refused with their own sentence.
An `.accdb` file with a password is encrypted, and its key is made anew for each request, which took about 0.4 s.
An `.mdb` file with a password is not encrypted: Access itself asks for the password, and so does this package, but it protects no byte of the file.
User accounts of a workgroup file are not read.

## What it supports

- The tree: the tables with the number of rows the file states for each, their columns with the types in the words of Access, and the linked tables by name.
- The relationships of a table. Access can keep one without enforcing it, and such a one is listed too.
- A linked table's source: its name, its kind and the name of the table it leads to.
- The editor: one JSON read request, below, with Studio's pages and with cancel.
- Health, and an overview with the version of the file, its size and the number of its tables.

No SQL is read: Access runs SQL in its own engine, which exists on Windows alone, and this package does not imitate it.
Agent mode and MCP are closed.

Not read in this version: primary keys, indexes, queries, forms, reports and macros.
Calculated columns, attachments and columns with several values in one cell are listed in the tree with their type, and a read leaves them out and names them.

## The read request

```json
{ "read": "Orders", "columns": ["Id", "City"], "where": { "City": "Ankara", "Quantity": { "gte": 5, "lt": 10 } } }
```

```json
{ "count": "Orders", "where": { "Paid": true } }
```

`columns` is a list of 1 to 255 names; without it every column that can be read is.
`where` holds 1 to 20 columns, each with a value or with 1 to 4 operators, and a row has to meet all of them.

| Operator | For |
|---|---|
| `eq`, `ne` | every type; with `null` for an empty cell, and that alone for binary columns and OLE objects |
| `lt`, `lte`, `gt`, `gte` | numbers and dates |
| `contains` | texts |

- Names of tables and columns, and texts, are compared with their upper and lower case as they stand.
- An empty cell meets `eq` with `null` and no other condition, so `ne` with a value leaves it out.
- A Currency, Decimal or Large Number column takes a whole number, or its digits between quotes, such as `"12.50"`, so no digit is lost.
- A date column takes `"2026-01-31"`, which is its midnight, or `"2026-01-31T10:00:00"`.
- A count reads the table to its end, so it is right where the number the file states, which the tree shows, is not: one of the sample files states 3 for a table of 4 rows.
- The rows come in the order the file holds them, which is mostly the order they were written in; there is no member that sorts.
- The page is Studio's own, so there is no member for a limit or an offset.

## What the values mean

| Type | Shown as |
|---|---|
| Currency, Decimal | text with all its digits |
| Large Number | a whole number of 64 bits |
| Single | the shortest digits that tell it from every other one, so 0.1 is `0.1` |
| Date/Time | text such as `2026-01-31T10:00:00`; a file keeps no time zone, and none is added |
| Date/Time Extended | the same with 7 digits behind the seconds |
| Replication ID | its 32 hexadecimal digits in lower case |
| Long Text | the text as it is stored, with the HTML marks of a rich text |
| Binary, OLE Object | bytes |

- A Date/Time before 1899-12-30 has the time Access shows: the time of day counts forward there too.
- A Yes/No is never empty: Access keeps "no" for an empty one.
- `#Error` stands where one cell could not be read while the rest of its row could, for example after a write that did not reach the disk.
  The answer counts such cells in a warning.
  A read in several parts tells of those behind its first part only at its end, and Studio 2.8.0 does not show a warning that comes then, so look for `#Error` itself.
- A row whose cell cannot be read for a condition is left out and counted in a warning of its own.
- A file of Access 97 keeps no mark of its code page.
  Its texts are read as Western European (Windows-1252), so other letters may show wrong, and Test Connection says so.

## Linked tables

A linked table is a name in this file for a table of another file or server.
It is listed and not opened, and a read of it is refused.
The path or the connection text that is stored with it, which can hold a password, is shown nowhere.

## How a file is read

The library that reads the file is synchronous, so each request reads in a process of its own and Studio goes on meanwhile.
That process gets the open file and no path, may read its own program and no other file, may write none, and ends with the request.
The password goes to it through its standard input, never as an argument or in its environment.
Under Node.js it is started with the host's own executable, and under Bun with the `node` found on `PATH`; Node.js 24 is the lowest version.

No lock is taken, so Access may have the file open.
A file that is written to while it is read ends the read with a sentence that says so, since its rows could be of two states.
What Access has not yet written to the file is not seen.

## Limits

| What | Limit |
|---|---|
| Reads at once, in the whole Studio process | 2; others wait for their turn |
| Time of a read or a count | 60 seconds, and never longer than Studio gives the call |
| Time of anything else | 15 seconds, or the same |
| Memory of the reading process | 512 MiB in all, of which a heap of 128 MiB |
| One row | 16 MiB |
| Tables listed | 10,000 |
| Descriptions of one call | 8 MiB |
| The request | 256 KiB |

They are there so that a damaged file ends one read and not Studio.
The time of a read runs from its start to its end, what passes between two parts of a result included.
A read whose result is left open therefore gives its turn back after that time, and its next part is refused.
The heap is held by Node.js itself, and the whole by the process, which looks at its own memory before it reads a page and ends itself above the limit.
One value can be put together between two looks, so the peak can pass the limit by the size of one.
The most a read of a sound file took was 261 MiB: rows with binary values of 11 MiB each, near the largest a row may hold.
A file of 200 MB read to its last row took 230 MiB.
There is no limit on the size of a file; the format ends at 2 GB.

A page behind a condition is found by reading the table from its start, and so is every count.
On a file of 200 MB with 1,370,000 rows, these were measured on a desktop machine:

| Request | Time |
|---|---|
| Test Connection | 0.04 s |
| the first 501 rows, and the last 100 | 0.1 s |
| a count of every row | 0.2 s |
| a count with a condition on a text, a whole number, a Double or a Yes/No | 0.4 to 0.5 s |
| the same on a Date/Time | 1.1 s |
| the same on a Currency | 38 s |
| every row to its end | 51 s |

So on a large table put a condition on a text or number column first where there is a choice: a row that does not meet it is not read further.
A Currency, a Decimal or a very long text belongs in the last condition, since a row is asked them in the order they are written.

## Measured, and not measured

The tests read real files of Access 97, 2003, 2007, 2010 and 2019, among them files with a password, deleted and moved rows, linked tables and every type with its least and greatest value.
No file of Access 2013 was at hand: its version is known by the number the format gives it, and no such file was opened.
`tests/fixtures/README.md` names the origin of each.
There is no live script, since there is no server: the tests drive the built package under Node.js on real files.
It was also run once in the Node mode of Electron 43.8, which the VS Code extension uses.

Not run: Studio on Windows, a file on a network disk, a file Access writes to at the same moment, and an Access 97 file with a password.
An `.accdb` file that is encrypted in a form the package does not know is refused with a sentence that says so.

## Security notes

- A file holds whole tables, and everyone who may use the connection may read all of it: a password of the file is no right of a user.
- The password, the path and the stored text of a link are kept out of every message, and no message repeats a word of the request or of the file.
- System tables, `MSysObjects` and the others, are not read.
