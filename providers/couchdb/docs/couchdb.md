# Apache CouchDB

`@libredb/provider-couchdb` reads and edits the documents of Apache CouchDB over its HTTP API: one JSON request in the editor for Mango queries, views, lists of documents and writes.
The package has been run against CouchDB 3.4.3 and 3.5.4, and 3.5.4 as a cluster of three nodes.

## Connection fields

| Key | What it does |
|---|---|
| `host` | One node, or the load balancer in front of a cluster; the dialog splits a pasted `https://` address into its parts. |
| `port` | Default `5984`; CouchDB serves TLS on `6984` unless configured otherwise. |
| `database` | The one database to work in. Empty for all of them, which only a server administrator may list. |
| `user`, `password` | A user of CouchDB. Both empty only for databases that are open to everyone. |
| `allowInsecureAuth` | Sends the password without TLS to a host that is not this machine. |

An address has no path: a CouchDB that a proxy serves under one is not reached.
The sign-in is sent with every request as Basic authentication; cookies, JWT and proxy authentication are not used.
A password goes without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
The certificate is checked against the host it is for, through an SSH tunnel too.

## The user's rights

A member of a database reads it and writes its documents; fill in `database` for such a user.
Only a server administrator lists the databases and reads the sizes of many at once, the nodes, the running tasks and the uptime: for another user these figures are left out.
A user who may not list databases still connects: the tree asks to fill in `database`, and Test Connection says so too.
CouchDB has no role that only reads, so a read-only connection is this package's doing alone: it refuses every write before a request exists.

## What it supports

- The tree: the databases by name, at most 10,000, each with its documents, its views and its design documents, at most 1,000.
  CouchDB declares no fields, so those of a database are read from its first 50 documents, or fewer where they are large, and are marked as sampled.
  The indexes shown are those for Mango queries.
  A design document or a view is left out where its name holds a control character, is longer than 1,000 characters, or is `.` or `..`, and a design document where its name begins with `_design/` once more.
- A source, as JSON: what the server says of a database, who may use it and its indexes; a view's functions; a design document as it is.
  A part is shown without indentation where indenting it would take more than 1,000,000 characters, and one longer than that is cut there.
- A click opens the documents of a database, or the rows of a view without its reduce.
  The generated query names the first 20 sampled fields.
- "Load more" goes on where the result stopped, and Cancel ends the request that is out.
- Health, an overview with the documents, the size, the nodes and the running tasks, and the first 100 databases with their documents and sizes.
  With more than 100 databases the overview counts them and leaves out their sum.

Agent mode and MCP are closed.

## The request

One JSON object with one operation, and in it `db` and the members below.

| Operation | Members beside `db` | What it does |
|---|---|---|
| `find` | `selector`, `fields`, `sort`, `limit`, `skip`, `use_index`, `allow_fallback`, `conflicts`, `update`, `partition` | a Mango query |
| `explain` | those of `find` | which index the query would take |
| `view` | `design`, `view`, `key`, `keys`, `startkey`, `endkey`, `startkey_docid`, `endkey_docid`, `inclusive_end`, `descending`, `include_docs`, `conflicts`, `reduce`, `group`, `group_level`, `update`, `limit`, `skip`, `partition` | the rows of a view |
| `all_docs` | `key`, `keys`, `startkey`, `endkey`, `inclusive_end`, `descending`, `include_docs`, `conflicts`, `limit`, `skip`, `partition` | the ids and revisions of documents, or whole ones |
| `get` | `id`, `rev` | one document, a row for each open revision, or the one `rev` names |
| `put` | `doc` | makes or changes one document |
| `delete` | `id`, `rev` | deletes one document |
| `bulk_docs` | `docs`, 1 to 1,000 | makes, changes or deletes several |

```json
{"find": {"db": "shop", "selector": {"type": "order", "total": {"$gt": 4}}, "fields": ["_id", "total"]}}
{"view": {"db": "shop", "design": "main", "view": "count", "group": true}}
{"put": {"db": "shop", "doc": {"_id": "p1", "_rev": "1-967a00dff5e02add41819138abb3284d", "price": 12}}}
```

Each line is a request of its own: the editor sends one at a time.

`design` is the name without `_design/`.
`limit` is that of the whole result; without one a result goes on for as long as rows are asked for.
A view of a partitioned design document needs `partition`.
CouchDB ignores a member it does not know, so the package refuses one that is not in the table, a member written twice, a key that stands twice in `keys`, and members that rule each other out, such as `key` beside `startkey`.
Search indexes, and with them `$text`, are not supported.

A first read of a view or an index waits until the index is built.
Where the time runs out before, the build goes on in the server, so run the request again later, or write `"update": false` to read what is there; the result then says that rows may be missing.
Cancel ends the request in Studio: the server goes on with a scan or a build it has begun.

## Writes

- A write that names a revision or deletes a document asks for confirmation in Studio.
  One that names none does not, since CouchDB refuses it where the nodes in reach hold a document of that id.
- A document is replaced as a whole: a field the text leaves out is gone, and so is an attachment.
  To keep the attachments, leave `_attachments` in the document as a read answered it.
  Attachments are not uploaded or shown.
- A change and a delete need the revision the document has now, `_rev` or `rev`; with another one nothing is written, and the refusal says so.
- A `_rev` for an id that no document has makes the document.
  A `delete` with a `rev` for such an id, and in `bulk_docs` a document with `"_deleted": true`, makes a deleted document.
- `bulk_docs` is no transaction: each document is written or refused by itself, and a row says which.
- Where nodes of a cluster are down, a write may be kept by fewer of them than the database asks for; the result says so.
  A document that the nodes in reach do not hold is then made beside the one the others have, without a question; once they are back, `get` shows both.
- No request is sent a second time.
  A write that ends without an answer says it may have been carried out.
- Not written here: design documents, local documents, databases, indexes and users.

The databases CouchDB keeps for itself, `_users`, `_replicator` and every name with a part that starts with `_`, are not opened, since they hold password hashes and the passwords of replications.
An administrator of the server can give the database of the users another name, which the package cannot know: under such a name it is opened like any other.

## What the values mean

A field is a column, and the value is what JSON holds.
An integer that a JavaScript number cannot hold is shown as its digits, also inside a list or an object.
CouchDB itself keeps a decimal number as a double, so `1.10` comes back as `1.1`, and a view's JavaScript rounds a large integer before it is emitted.
A document is stored to any depth; what lies deeper than 100 levels is shown as text.
A field a document does not have is left out of its row; Studio's grid shows `NULL` there, as it does for `null`.
A field with an empty name is shown as `(No column name)`.
A field whose name is longer than 1,000 characters has no column, and the result says how many a document has; `all_docs` with its id as `key` and `include_docs` shows the whole document in one cell.

## Pages

A view and `all_docs` go on from the key of the next row, so a document that is written or deleted in between takes no row of another with it, and makes none come twice.
A document that is itself changed in between may have its rows shown as they were, as they are now, or both.
Reduced rows, the rows of `keys`, and those of a document whose two keys are written differently and equal to the server, go on by their number, which such a write moves.
A view read with a `skip` goes on by number too where every row of its first part is of one document.
A read that has gone on by number does so to its end.
`find` goes on from the place of the last document it read: where that document is deleted, or moves in the index, before the next part is read, one document is left out of the result, measured on 3.4.3 and 3.5.4.

## Limits

- An answer may hold 32 MiB and 1,000,000 values, where an object with a member named by a number, such as `2024`, counts as ten, and the answers to one call of the tree or a panel 32 MiB together.
  A read asks for at most 500 rows at a time, and for fewer where they take more than 4 MiB together.
- The editor's text may hold 1 MiB.
- A result holds at most 1,000 columns.
- A text of the server that is longer than 64 KiB is not quoted in a message.
- A request of the tree or a panel may take 30 seconds; one of the editor as long as Studio waits.
  Both end sooner where the connection's statement timeout says so.
  4 are open at once.
- For "Load more" a connection holds the last page of each result, at most 4 results and 8 MiB, the newest first; the newest one is held whatever its size.
  A result it no longer holds is run again.
  A page already read is not held any more, so of two tabs with the same statement the one that stands behind runs it again.

## Measured against live servers

`bun run live:couchdb` starts the images the manifest names as tested, one after the other, fills them, and checks the built bundle under Bun and under Node.js; then it starts three nodes, and stops two of them.
Its `--capture` option writes the answers the tests replay.
With `COUCHDB_LIVE_LARGE=1` it also reads a database of 300,000 documents to its end.
Not measured: IBM Cloudant, PouchDB Server, and CouchDB older than 3.4.

## Security notes

- The password is sent with each request, so it needs TLS outside this machine.
- The password and the header made of it are kept out of every message, also where a server repeats them.
  An answer that holds that header is not shown.
- A redirect is refused, so a request goes to the configured host alone.
- The first read of a view builds its index, which runs the JavaScript of its design document on the CouchDB server and never in Studio.
