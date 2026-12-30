# Chroma

`@libredb/provider-chromadb` reads and edits the records of Chroma over version 2 of its HTTP API: one JSON request in the editor to read records, search by an embedding, count, and write.
The package has been run against Chroma 1.0.0 and 1.5.9.

## Connection fields

| Key | What it does |
|---|---|
| `host` | A Chroma server, or the gateway in front of it; the dialog splits a pasted `https://` address into its parts. |
| `port` | Default `8000`. |
| `tenant` | The tenant to work in. Empty for `default_tenant`; the server lists no tenants. |
| `database` | The one database to work in. Empty for every database of the tenant. |
| `user` | Only for a gateway that asks for a user name and a password. |
| `password` | With `user` it is sent as Basic authentication, and alone as an API key in the header `x-chroma-token`. |
| `allowInsecureAuth` | Sends the key or the password without TLS to a host that is not this machine. |

An address has no path: a Chroma that a gateway serves under one is not reached.
A key or a password goes without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
The certificate is checked against the host it is for, through an SSH tunnel too.

## Who may read and write

The open-source server has no sign-in of its own: it takes any key or none, so whoever reaches its port can read and write.
A gateway in front of it is what checks a key, and the package shows what the gateway refuses.
A read-only connection is therefore this package's doing alone: it refuses every write before a request exists.

## The version

Releases of the server state `1.0.0` as their version, whichever they are; 1.0.0 and 1.5.9 both do.
The package shows `1.x` there, and any other version as the server states it.
Test Connection tells of a version that is not `1.0.0`, since the package has not been run against it.

## What it supports

- The tree: the databases of the tenant, at most 1,000, each with its collections by name, at most 5,000.
  A collection declares no columns, so those of its metadata are read from its first 50 records, and are marked as sampled.
- A source, as JSON: what the server says of a collection, its configuration with the index and the distance, its schema where the release has one, and the sampled metadata keys.
- A click opens the records of a collection.
- "Load more" goes on where the result stopped, and Cancel ends the request that is out.
- Health, an overview with the number of databases and collections, and the first 100 collections with their number of records.
  With more than 100 databases, or one that the sign-in may not read, the overview leaves out the number of collections.

Agent mode and MCP are closed.

## The request

One JSON object with one operation, and in it `collection`, a name and not an id, and the members below.
`database` names another database of the tenant than the connection's, or than `default_database` where the connection names none.

| Operation | Members beside `collection` and `database` | What it does |
|---|---|---|
| `get` | `ids`, `where`, `where_document`, `include`, `limit`, `offset` | records, in the order of the server |
| `query` | `query_embeddings`, `n_results`, `ids`, `where`, `where_document`, `include` | the nearest records of each embedding |
| `count` | none | the number of records |
| `add` | `ids`, `embeddings`, `documents`, `metadatas`, `uris` | makes new records |
| `update` | those of `add` | changes records that are there |
| `upsert` | those of `add` | makes records, and replaces those that are there |
| `delete` | `ids`, `where`, `where_document` | deletes records |

```json
{"get": {"collection": "docs", "where": {"lang": "en"}, "limit": 100}}
{"query": {"collection": "docs", "query_embeddings": [[0.1, 0.2, 0.3]], "n_results": 5}}
{"update": {"collection": "docs", "ids": ["a"], "metadatas": [{"lang": "tr"}]}}
```

Each line is a request of its own: the editor sends one at a time.

`include` names what is read beside the id: `documents`, `metadatas`, `embeddings`, `uris`, and in `query` `distances`.
Without it a read has `documents` and `metadatas`, and a `query` the `distances` too.
`limit` is that of the whole result; without one a result goes on for as long as rows are asked for.
Chroma ignores a member it does not know, so the package refuses one that is not in the table, and a member written twice.

`query_texts` is not taken: the function that makes an embedding of a text runs in Chroma's client libraries and not in the server.
For the same reason `add` and `upsert` need `embeddings`.

What the server makes of a filter:

- `where` takes one key for each object; `$and` and `$or` join several.
- `$ne` and `$nin` also match a record that does not have the key, and on 1.5.9 so does `$not_contains` on a metadata key, in a `delete` too.
- An empty `$and` matches every record, and an empty `$or` none.
- 1.0.0 refuses `$regex` in `where_document`.
- In the text of `$contains` and `$not_contains` for a document, 1.0.0 reads `%` as any text and `_` as any one character; 1.5.9 reads both as they are written.

A search goes through an approximate index, so with a large `n_results` it may answer fewer records than the collection has, and may miss a near one.
A `query` of a collection that never had a record is not sent and has no rows, since 1.0.0 gives such a collection the dimension of the first search.

## Writes

- `update`, `upsert` and `delete` ask for confirmation in Studio. `add` does not, since it changes no record that is there.
- Before a write that names `ids`, the package looks which of them the collection holds.
  An `add` of a record that is there and an `update` of one that is not are refused, and nothing is written: the server's own answer does not say which records it left as they were.
  The look and the write are two requests: a record that another client adds or deletes between them is treated as the server does.
- The row a write answers has the number of ids it named, and for `upsert` and `delete` how many of them were there before.
- A `delete` by a filter answers how many records it deleted. 1.0.0 does not say it, and the result tells so.
  The records are not counted before the question.
- A `delete` needs `ids`, or a filter that names a condition.
  One that names none is refused in every form: an empty object, an empty `$and`, `$or` or `$nin` at any depth, and an empty text in `where_document`.
- A `delete` takes no `%`, `_` or U+0000 in a document text of `$contains` or `$not_contains`, and no U+0000 in one of `$regex`, since not every release reads them as they are written.
  Read the records, and delete them by `ids`.
- `delete` takes no `limit`, which not every release reads.
- No request is sent a second time.
  A write that is cancelled, or whose time ends, before it was sent says that nothing was written; one that ends without an answer says it may have been carried out.
- Not written here: collections, databases and tenants.

## What the values mean

A result has the column `id`, then `distance`, `document`, `uri` and `embedding` as far as they are read, then one for each metadata key.
A `query` with several embeddings has the column `query` first, the number of the embedding from 1.

A metadata key with one of those names, an empty one, and one that starts with `metadata.` is shown as `metadata.` and the key.
A key a record does not have is left out of its row; Studio's grid shows `NULL` there.
A result holds at most 1,000 columns, and a key longer than 1,000 characters has none, which the result says.

An integer that a JavaScript number cannot hold is shown as its digits, also inside a list.
The server keeps a whole number of 64 bits; the package refuses to write a larger one, which would be kept as a rounded decimal.
A decimal number is kept as a double, and an embedding as 32 bit floats: `16777217` in an embedding comes back as `16777216`.
A number that no 32 bit float holds is refused before it is sent.
1.0.0 refuses a list in metadata.
The server reads the metadata keys `chroma:document` and `chroma:uri` as the document and the URI of the record.

## Pages

The server counts records by their place and has no cursor.
After each part but the first, the package therefore asks for the ids of the up to 299 records before it and the one there, and asks for the part again from the first one that was not read, where the part does not begin with it.
So no record that stays is left out, and none comes twice, while others delete and add, as long as fewer than 299 of the records it has read are deleted since the part before.
Where more are deleted, the read ends with an error where it can tell, and asks to be run again; it may leave records out where 300 or more were deleted and some of them added again.
A server has to answer 300 ids to one `get`; one that answers 250 to 299 is asked for the rest, but not for the records an `offset` leaves out.
Where ids are longer than about 28,000 characters fewer of them are kept, and fewer deleted records can be followed.
A record that is deleted and added again during the read is a new record, and may come again.
Of the records that a text with an `offset` leaves out, the last 299 are known in the same way.
With a `where`, a record that enters or leaves the filter while it is read may come twice or not at all.

## Limits

- An answer may hold 32 MiB and 1,000,000 values, where an object with a member named by a number, such as `2024`, counts as ten, and the answers to one call of the tree or a panel 32 MiB together.
  A read asks for 250 new records at a time, and for fewer where they take more than 4 MiB together.
- The editor's text may hold 1 MiB, and a write or a read by `ids` 1,000 of them.
- A `query` takes 100 embeddings and answers at most 10,000 rows and 2,000,000 cells.
- A text of the server that is longer than 64 KiB is not quoted in a message.
- A request of the tree or a panel may take 30 seconds; one of the editor as long as Studio waits.
  Both end sooner where the connection's statement timeout says so.
  4 are open at once.
- A part of a source is shown up to 1 MiB of JSON, without indentation where that makes it longer.
- For "Load more" a connection holds the last page of each result, at most 4 results and 8 MiB of memory, the newest first; the newest one is held whatever its size.
  A result it no longer holds is run again.

## Measured against live servers

`bun run live:chromadb` starts the images the manifest names as tested, one after the other, fills them, and checks the built bundle under Bun and under Node.js, also through a gateway that asks for a key.
Its `--capture` option writes the answers the tests replay.
Not measured: Chroma Cloud, a Chroma of several nodes, and releases older than 1.0.0.

## Security notes

- The key or the password is sent with each request, so it needs TLS outside this machine.
- It is kept out of every message, also where a server repeats it.
- An answer that holds it is not shown, if it has 16 characters or more: ordinary records would hold a shorter one by chance.
  It is looked for as it is and as it was sent; another form that the server made of it, such as URL encoding or the base64 of the password alone, is not recognised.
- A redirect is refused, so a request goes to the configured host alone.
