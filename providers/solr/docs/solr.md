# Apache Solr

`@libredb/provider-solr` searches and edits the collections of a SolrCloud and the cores of a standalone Solr server, over Solr's HTTP API.
The package has been run against Solr 9.11.0 and 10.1.0, each as a standalone server and as a SolrCloud of one node, and what this document says of the server was measured there.

## Connection fields

| Key | What it does |
|---|---|
| `host` | One Solr node, or a proxy in front of it; the dialog splits a pasted `https://` address into its parts. In a SolrCloud any node answers for all of them. |
| `port` | Default `8983`. |
| `user`, `password` | Basic sign-in. Leave both empty for a server without sign-in. |
| `apiPath` | The path Solr is served under, `/solr` where it is empty. |
| `allowInsecureAuth` | Sends the password without TLS to a host that is not this machine. |

A password crosses the network without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
The certificate is checked against the host it is for, through an SSH tunnel too.
Basic is the one sign-in the package offers: no bearer token and no Kerberos.

## The user's permissions

These are the names of Solr's rule based authorization:

| Permission | What needs it |
|---|---|
| `read` | Searching, and reading the fields the index holds. |
| `schema-read` | The columns and the schema of a collection, and reading a result page by page. |
| `collection-admin-read` | The tree and the panels of a SolrCloud. |
| `collection-admin-edit` | The sizes in the panels of a SolrCloud, which Solr counts with the requests that change collections; without it they are left out. |
| `core-admin-read` | The tree and the panels of a standalone server. |
| `config-read` | The server's version, uptime and memory. |
| `update` | The editor's writes. |

A user who may not list still connects: Test Connection says so, the tree says why it is empty, and the editor searches the collections the user may read.
A collection this user may not read stands in the tree, and opening it shows the refusal; the tables panel and the description of all collections leave it out, and are refused only where the user may read none.

## What it supports

- The tree: the collections and aliases of a SolrCloud, or the cores of a standalone server, by name, at most 10,000 of each.
  Its columns are the fields the schema names, the unique key first, and then the fields the index holds under a dynamic rule of the schema.
  A list has `[]` behind its type, and a field that is not stored is marked as one a search does not return.
- The source: the schema, and with it the state of a collection, the status of a core or the definition of an alias, as the server's own JSON.
  A part is shown without indentation where indenting it would take more than 1,000,000 characters, and one longer than that is cut there.
- A click opens a search with a limit of 50, and the generated query names up to 20 fields, without those Solr keeps for itself, such as `_version_`.
- The editor: one JSON request, below.
- "Load more" goes on from the cursor where the result stopped.
- Cancel ends the request in Studio.
  The server, a SolrCloud as well as a standalone one, goes on with the search until its time limit, which the package sends with every search.
  The package does not send the parameters by which a SolrCloud ends a search earlier.
- Health, an overview, and the first 100 collections or cores with their documents and sizes.
  A size in a SolrCloud is that of the leading replica of each shard.
  The overview adds sizes up for at most 100 collections, and leaves the size out for more.
- An alias with the name of a collection is what Solr reads under that name, so the fields, the documents and a search are those of the alias.
  The size, which would be the collection's, is left out of such a row, and out of every row for a user who may not list the aliases.

Agent mode and MCP are closed.

## The request

One JSON object with one operation:

| Operation | Members |
|---|---|
| `query` | `collection`, `query`, `filter`, `fields`, `sort`, `limit`, `offset`, `facet`, `params` |
| `add` | `collection`, `docs`, `commit`, `commitWithin` |
| `delete` | `collection`, `ids` or `query`, `commit`, `commitWithin` |
| `commit` | `collection` |

```json
{
  "query": {
    "collection": "products",
    "query": "name:lamp",
    "filter": ["price:[10 TO 50]"],
    "fields": ["id", "name", "price"],
    "sort": "price asc",
    "limit": 100
  }
}
```

The members of `query` are those of Solr's JSON Request API, so its query DSL, local parameters such as `{!knn}` and transformers such as `[child]` work in them.
A collection is one name: a collection, an alias or a core.

- Without `limit` the search is read to its end, 500 documents a request, or fewer where they take more than 4 MiB together, as Studio asks for rows.
  The package adds the unique key to the sort, which the cursor needs.
- With `limit`, at most 10,000, it is one request, and the result says how many more documents match.
  `offset` needs `limit`.
- With `facet` it answers the facets alone.

`params` takes the parameters of the query parsers, such as `defType`, `qf` and `mm`, those of highlighting, such as `hl` and `hl.fl`, each also for one field as `f.<field>.hl.<name>`, and `NOW`, `TZ`, `_route_`, `shards.tolerant` and `shards.preference`.
Another parameter is refused before anything is sent, since it could name another handler, another server or another form of the answer.
`queries` is not taken, because Solr reads its names as parameters too.
A join with `solrUrl` is refused, because it makes the server send a request to another address; a join within the server works.

## Writes

- `add` takes 1 to 1,000 documents and replaces a document whose key is there already.
  Solr adds them one by one: where it refuses one, those before it may have been added, and the message says so.
- `delete` takes 1 to 1,000 ids, or a query.
- A write is seen by a search after a commit: write `"commit": true`, `"commitWithin"` with milliseconds, or run `commit`.
  Without one the result says so.
- `add` and `delete` ask for confirmation in Studio, and a delete by query for the connection's name too.
- On a read-only connection every write is refused before it is sent.
- No request is sent a second time.
  A write that ends without an answer says it may have been carried out.
- Solr does not say how many documents a delete removed, so the result counts the ids it was sent.

The package makes, changes and drops no collection, core, alias or field.

## What the values mean

| In Solr | Cell |
|---|---|
| number | a number, or the text of its digits where a number would lose one, as in most values of `_version_` |
| date | Solr's text, such as `2026-12-28T10:11:12.345Z` |
| binary | its base64 text |
| field of many values, vector | a list |
| child document, from `[child]` | a document, with every number's own digits |
| `NaN`, `Infinity` | text |

The columns are the fields of the documents read first, in the order the server writes them; a later page adds its new ones after them.
A field a document does not have is left out of its row; Studio's grid shows `NULL` there.

What was highlighted is the column `[highlighting]`.
It is joined to its document by the unique key, so name that field in `fields` too.

Facets are one table.
`[facet]` is the facet's name, and a row without one is the count over all matches.
Each bucket is a row with its `val`, its `count` and its statistics, and `[part]` names a row that is no bucket, such as `missing`, `numBuckets` or `after`.
A facet inside a bucket is a document in its cell.

## Limits

- An answer may hold 32 MiB and 1,000,000 values, where an object with a member named by a number, such as `2024`, counts as ten, and the answers to one call of the tree or a panel 64 MiB together: the schemas of 200 collections with 500 fields each fit.
- All collections at once are described for the first 200 by name.
- A message of the server longer than 65,536 characters is not shown; a sentence that says so stands in its place, and of a shorter one the first 2,000 characters are shown.
- A result holds at most 1,000 columns, and a table of facets 10,000,000 cells.
- A request may take 30 seconds, less where the connection's statement timeout says so, and 4 are open at once.
  The server is told the same limit; a search it stops there answers what it found, and the result says that it is partial.
- For "Load more" a connection holds the last part of each result, for at most 4 results and 8 MiB together, the newest first; the newest one is held whatever its size.
  A result it no longer holds is run again.
- A collection whose schema has no unique key is read with a `limit` only.

## Measured against live servers

`bun run live:solr` starts the two images the manifest names as tested, each as a SolrCloud and as a standalone server, one after the other, fills them, and checks the built bundle under Bun and under Node.js.
Its `--capture` option writes the answers the tests replay.
Not measured: a SolrCloud of several nodes, Solr behind a proxy with a path of its own, and a sign-in that a proxy asks for.

## Security notes

- The password is sent with every request, as Basic sign-in does, so it needs TLS.
- The password and its Basic form are kept out of every message, also where a server repeats them.
- A redirect is refused, so a request goes to the configured host alone.
- Every path the package sends stands in one closed table, and one of them writes.
