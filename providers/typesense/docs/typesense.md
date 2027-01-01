# Typesense

`@libredb/provider-typesense` searches Typesense over its HTTP API, with one JSON search in the editor.
The package has been run against Typesense 29.1 and 30.2, and what this document says of the server was measured there.
It writes nothing: every request reads, and the only POST among them is a search.

## Connection fields

| Key | What it does |
|---|---|
| `host` | A Typesense node, or the proxy in front of it; the dialog splits a pasted `https://` address into its parts. |
| `port` | Default `8108`. |
| `password` | An API key, a scoped search key among them. |
| `collection` | Only for a key that may search named collections and do nothing else: one of them, by which the key is tried. |
| `allowInsecureAuth` | Sends the key without TLS to a host that is not this machine. |

An address has no path: a Typesense that a proxy serves under one is not reached.
The key goes without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
The certificate is checked against the host it is for, through an SSH tunnel too.
`collection` opens a connection and bounds nothing: the collection that is read is the one the request names.

For Typesense Cloud enter the node's host name, port 443 and an SSL mode that checks the certificate.
This follows Typesense's public documentation and was not tried against the service.

## The key

Make a key for Studio with the collections it should see and the actions it needs:

| To do this | The key needs |
|---|---|
| search | `documents:search` |
| fill the tree with collections | `collections:list`, and `collections:get` to describe one and show its source |
| see aliases, presets and stopwords | `aliases:list`, `presets:list`, `stopwords:list` |
| see synonyms and curations | `synonym_sets:list`, `curation_sets:list`; on 29.1 `synonyms:get`, `overrides:get` |
| see analytics rules | `analytics/rules:list` |
| see the version, and the figures of the overview | `debug:list`, `stats.json:list`, `metrics.json:list` |
| see API keys | `keys:list` |

What a key may not read is named with the action it lacks, and the rest is shown.
A key opens a connection if it has `debug:list` or `collections:list`, or if it may search.
The last is tried with an empty search in `collection`, or in one named `studio-sign-in-check`, which need not exist.

A key with `keys:list` can probably do everything on the server, so Test Connection warns of it.
It also warns of a version that was not tested, of an empty tree and of its cause.

A scoped key that sets `limit`, `offset`, `page`, `per_page`, `group_by` or `preset` itself is refused: the server puts these over what each search here asks for.
So is one that sets `enable_analytics` to anything but `false`, since the server would write the text of each search down.
Its `filter_by` and `limit_hits` hold as they do anywhere.
Any other parameter it sets, such as `q`, `query_by`, `sort_by`, `facet_by` or `hidden_hits`, takes the place of the one in the text, and the result does not say so.

A key for some collections bounds the collections it reads by name.
A search that joins another collection through a reference field also returns what it joins there.

## The request

One JSON object with one search:

```json
{"search": {"collection": "books", "q": "*"}}
{"search": {"collection": "books", "q": "river", "query_by": "title,author", "filter_by": "year:>1990", "limit": 100}}
{"search": {"collection": "books", "q": "*", "sort_by": "year:desc", "include_fields": "title,year"}}
{"search": {"collection": "books", "q": "*", "facet_by": "genre,year", "max_facet_values": 20}}
{"search": {"collection": "books", "q": "*", "vector_query": "embedding:([0.1, 0.2, 0.3], k: 100)"}}
```

Each line is a request of its own: the editor sends one at a time.

`collection` is the name of a collection or an alias, and `q` is the text, where `*` matches every document.
The other members are parameters of Typesense by their own names, each a text, a number, or `true` or `false`; a list is one text with commas.

| For | Members |
|---|---|
| what is searched | `query_by`, `query_by_weights`, `filter_by`, `vector_query`, `prefix`, `infix`, `num_typos`, `drop_tokens_threshold`, `typo_tokens_threshold`, `prioritize_exact_match`, `exhaustive_search`, `text_match_type` |
| which hits, in which order | `sort_by`, `limit`, `offset`, `pinned_hits`, `hidden_hits` |
| what of them | `include_fields`, `exclude_fields`, `highlight_fields`, `highlight_full_fields`, `highlight_affix_num_tokens` |
| what the server keeps of searches | `enable_curations`, `enable_synonyms`, `synonym_sets`, `stopwords` |
| how long the server works on it | `search_cutoff_ms`, 15,000 without one and at most 30,000 |
| counts in the place of hits | `facet_by`, `facet_query`, `max_facet_values`, 100 without one and at most 10,000 |

Typesense takes a parameter it does not know without a word, so a member that is not in the table is refused before anything is sent, and so is one written twice.
`page`, `per_page` and `limit_hits` are `limit` and `offset` here, and `enable_overrides` is `enable_curations`.
Not taken: `preset`, whose parameters may switch on more than a search, groups, and everything that calls a language model of the server.

`limit` is that of the whole result; without one a result goes on for as long as rows are asked for.
With `"limit": 0` the answer is the number of documents that match.

Three things are added to each search.
It is not counted in the server's analytics.
It may not send its text to the model of another service, as said below.
And `id` is added to `include_fields` where that names fields, since every row needs its `id` to be told from others; an `exclude_fields` that takes it out is refused.

## Rows

A result has a column for each field, `id` first and the others in the order of the first document that has them.
A field a document does not have is left out of its row; Studio's grid shows `NULL` there.
What the server says of a hit stands last, and only where it says something:

| Column | What it is |
|---|---|
| `_highlight` | the words that were found, where the search is for a text |
| `_text_match` | how well the text matches, where the search is for one |
| `_vector_distance` | the distance to the vector that was searched for |
| `_geo_distance_meters` | the distance to the point that `sort_by` names |
| `_curated` | `true` for a row that a curation or `pinned_hits` placed |

A field of the document with such a name keeps its value, and the figure is left out.

A whole number that a JavaScript number cannot hold is shown as its digits, also inside a list or an object.
A number with a fraction is a double.
A row whose lists and objects take 1 MiB or more and hold more than 250,000 items shows them as their text.

A curation of a collection puts documents at places of its own and hides others, for every search that fits its rule.
Where a page has such a row the result says so; `"enable_curations": false` shows the collection without them.
A curation that only hides documents, filters them or changes the text of the search marks no row, so nothing is said of it.
A click in the tree reads without them.

## Facets

`facet_by` answers one table: a row for each value with its count, in the server's order, and for each facet of numbers a row with `min`, `max`, `sum` and `avg`.
The counts are taken over every document that matches, and the result says so where the server estimated them, or where there are more values than were asked for.
The server tells values apart by their first 255 characters, so longer ones that begin alike are one row.

## Pages

Typesense counts hits by their place and has no cursor, so a document that is added or deleted moves those behind it.
Each request therefore begins at the last row that was read, and goes on only where that row stands there unchanged.
Where it does not, the rows read last are looked for around that place, and the read goes on behind them.
So a document that nobody changes is given once, neither left out nor twice, while others add, delete and change documents.
One that is changed during the read may be given twice, before and after, or not at all.

- Rows are told apart by their `id` and by what the result shows of them.
  Where the last row that was read moves for a reason the result does not show, as by a field that `include_fields` left out, or is deleted and added again unchanged, and lands exactly on the place it had, the move is not seen.
- The last 1,000 rows are known.
  Where more changed than they can tell, the read ends with an error and not with rows that may be wrong.
- Some searches have another order in every request.
  They are read with one request of at most 250 hits, and the result says which reason it has: `_rand()`, a sort with `buckets` or `bucket_size`, a rank of text and vector together, `vector_query` without `k`, and a reference in `include_fields` whose `id` may stand in the place of the document's.
- A scoped key or a setting of the server may bound how many hits a search gives, and the result says so where more match.
- A curation, or a scoped key, may sort by chance without a word in the request.
  Where other rows were read than there are at the end, for this reason or because others wrote meanwhile, the result says so.
- A search that the server stopped after its time says that rows may be missing.
  The server sometimes has no row at all by then; the run then ends with an error.

## The models of a field

A field may be embedded by a model, and a search by such a field first turns its text into a vector.
Where the model belongs to another service, the server would send the text of the search there.
The package asks for that not to be tried, so the search ends with an error, and nothing is sent: this was measured with a service that listened in the place of the model.
A search of other fields, or with the numbers of a vector, works on such a collection.

A scoped key that sets `remote_embedding_num_tries` itself would overrule that, so a connection with one is refused.
A model that the server runs itself was not tried.

## What it supports

- The tree: collections, aliases, synonym sets, curation sets, presets, stopwords, analytics rules and API keys, at most 10,000 of each.
  29.1 keeps synonyms and curations with each collection, so there they are in the source of the collection.
- A collection's columns are the fields of its schema.
  The fields that are indexed, sorted by, counted as facets or searched inside of are shown as the indexes `search`, `sort`, `facet` and `infix`.
- A source, as the server's JSON.
  It shows an API key's description, actions, collections and end, and none of its characters.
  Of the model of a field it shows the name and the prefixes, and only the names of its other settings.
- A click opens 50 documents of a collection, without the numbers of vectors and the bytes of images.
- "Load more" goes on where the result stopped, and Cancel ends the request; the server may work on its search until `search_cutoff_ms` ends it.
- Health, and an overview with the collections and documents this key may read, the memory and disk of the machine, and the searches and writes of each second.
  The 100 collections with the most documents are listed beside it.

Agent mode and MCP are closed.

## Clusters

A connection is one node.
A node that lost its cluster answers nothing but that it is not ready: of three nodes, the third one said so within about ten seconds after the two others were stopped, and went on with the pages of an open result until then.
A node that follows the leader has new documents a moment later.
Health says whether the node is a follower.

## Limits

- An answer may hold 32 MiB and 1,000,000 values, where an object with a member named by a number, such as `2024`, counts as ten, and the answers to one call of the tree or a panel 64 MiB together.
- One request asks for up to 997 rows, in four searches of 250 that overlap in one row.
  A server that was started with a smaller `--max-per-page` is asked for that many.
  The searches of one request share the time of `search_cutoff_ms`, so a large page may be stopped where a small one is not.
- Where rows take more than 4 MiB together they are asked for again in smaller parts.
  A page of 500 documents of 200 KB took 39 requests and 4 seconds, one of 500 vectors of 1,536 numbers 10 requests and 2 seconds, and 100,000 small documents 101 requests and 5 seconds.
- A result holds at most 1,000 columns.
- The editor's text may hold 256 KiB, `limit` 10,000, and `offset` 4,294,967,295.
- The tree describes at most 200 collections at once.
- A message of the server is shown to its first 2,000 characters, and not at all where it is longer than 65,536.
- A search may take 60 seconds, another request 30, and an open 10 in all, or less where the connection's statement timeout says so; 4 are open at once.
- For "Load more" a connection holds the last page of each result, at most 4 results and 8 MiB of memory, the newest first; the newest one is held whatever its size.
  A result it no longer holds is run again.
- A name of `.` or `..` cannot stand in an address, so such a collection is listed and searched, and has no source.

## Measured against live servers

`bun run live:typesense` starts the images the manifest names as tested, one after the other: as one node, with TLS, with a smaller `--max-per-page`, and as three nodes of which two are stopped.
It fills them, and checks the built bundle under Bun and under Node.js, the cluster under Bun alone.
It compares what the server holds before and after everything the package does, and its `--capture` option writes the answers the tests replay.
Not measured: Typesense Cloud, a model the server runs itself or one that is really asked, versions before 29.1, and versions between and after the two.

## Security notes

- The key is sent with each request, so it needs TLS outside this machine.
- It is kept out of every message, also where a server repeats it.
- An answer that holds it is not shown, if it has 16 characters or more: ordinary documents would hold a shorter one by chance.
  It is looked for as it is, as JSON and an address write it, in base64, and inside of texts that are JSON themselves.
  Where a document holds it, a search that names the other fields in `include_fields` goes through.
- A redirect is refused, so a request goes to the configured host alone.
- A document is shown as it is, and can hold personal data.
