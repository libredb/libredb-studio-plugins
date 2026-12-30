# Meilisearch

`@libredb/provider-meilisearch` reads, searches and edits the documents of Meilisearch over its HTTP API, with one JSON request in the editor.
The package has been run against Meilisearch 1.35.1 and 1.60.2.

## Connection fields

| Key | What it does |
|---|---|
| `host` | A Meilisearch server, or the proxy in front of it; the dialog splits a pasted `https://` address into its parts. |
| `port` | Default `7700`. |
| `password` | An API key or a tenant token. Empty for a server without a master key. |
| `allowInsecureAuth` | Sends the key without TLS to a host that is not this machine. |

An address has no path: a Meilisearch that a proxy serves under one is not reached.
The key goes without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
The certificate is checked against the host it is for, through an SSH tunnel too.

## The key

Make a key for Studio, with the indexes it should see and these actions:

| To do this | The key needs |
|---|---|
| open a connection | `version`, `indexes.get` or `search` |
| fill the tree and show a source | `indexes.get`, `documents.get`, `settings.get`, `stats.get` |
| search | `search`, and `settings.get` to be told where an index cuts the hits or the facet values off |
| read documents | `documents.get`, and `indexes.get` to page through them |
| see tasks | `tasks.get` |
| add and update | `documents.add`, `indexes.get`, `tasks.get` |
| delete | `documents.delete`, `tasks.get` |
| cancel a write | `tasks.cancel` |

On 1.60.2 a key for chosen indexes cannot have `version`; the package then shows no version.
What a key may not read is left out or named, and the rest is shown.
A key that has none of the three actions of the first row cannot open a connection.
A key without `version` and `indexes.get` is tried with an empty search in an index named `studio-sign-in-check`, which need not exist and is not made by it.

## What it supports

- The tree: the indexes this key may list, at most 10,000, without a level above them.
  An index declares no fields, so they are read from its first 50 documents and marked as sampled; the server's own count of fields adds those no sampled document has.
  What a filter and a sort may name is shown as the two indexes `filterable` and `sortable`.
- A source, as JSON: the index, its settings and its statistics.
  Members this package knows are shown; of an embedder that is what it does, and the names of the others.
- A click opens 50 documents of an index.
- "Load more" goes on where the result stopped, and Cancel ends the request that is out.
- Health, an overview with the waiting and running tasks, and the 100 indexes with the most documents.
- Test Connection tells of a version older than 1.35, an empty tree and its cause, and a server that asks for no key.

Agent mode and MCP are closed.

## The request

One JSON object with one operation, and in it the members below.

| Operation | Members | What it does |
|---|---|---|
| `documents` | `index`, `ids`, `filter`, `sort`, `fields`, `limit`, `offset` | documents, in the order of the server or of `sort` |
| `search` | `index`, `q`, `filter`, `sort`, `limit`, `offset`, `facets`, `distinct`, `vector`, `hybrid` and those of the next list | the hits of a search, the best first |
| `tasks` | `uids`, `statuses`, `types`, `indexUids`, `limit` | the server's tasks, the newest first, 20 without `limit` |
| `add` | `index`, `documents` | adds documents, and replaces those whose id is there |
| `update` | `index`, `documents` | adds documents, and changes the named fields of those whose id is there |
| `delete` | `index`, and `ids` or `filter` | deletes documents |

A `search` also takes `attributesToRetrieve`, `attributesToSearchOn`, `attributesToHighlight`, `highlightPreTag`, `highlightPostTag`, `attributesToCrop`, `cropLength`, `cropMarker`, `matchingStrategy`, `locales`, `rankingScoreThreshold`, `showRankingScore`, `showRankingScoreDetails` and `showMatchesPosition`.

```json
{"documents": {"index": "movies", "filter": "year > 1990", "sort": ["year:desc"], "limit": 100}}
{"search": {"index": "movies", "q": "river", "attributesToHighlight": ["title"]}}
{"search": {"index": "movies", "q": "river", "facets": ["genre"]}}
{"tasks": {"statuses": ["enqueued", "processing"]}}
{"update": {"index": "movies", "documents": [{"id": 1, "year": 1951}]}}
```

Each line is a request of its own: the editor sends one at a time.

`limit` is that of the whole result; without one a result goes on for as long as rows are asked for.
`ids` stands without `limit`, `offset` and `sort`, and the result says how many of them were not found.
A member that is not in the table is refused, and so is one written twice.
`hybrid` needs `vector`, since the server would otherwise send the text to its embedder.

With `facets` a search answers one table: a row for each value and its count, and one with the least and the largest value of a facet of numbers.
The values of a facet stand in the order the index is set to.

## Searches

- How many documents match is an estimate of the server's.
- An index answers no more hits to one search than its setting `maxTotalHits`, 1,000 unless it was changed; the result says where more may match.
  `documents` with a `filter` has no such end.
- The server ends a search after 1.5 seconds unless the index's `searchCutoffMs` says otherwise, and answers what it found by then; the answer does not tell whether that was the case.
- Each part of a result is a search of its own, so hits may move between two pages when the index changes.

## Writes

- `add`, `update` and `delete` ask for confirmation in Studio.
  A read-only connection refuses them before a request exists, and asks for no task to be cancelled.
- The server carries a write out as a task. The run waits for its end, up to 25 seconds or what the statement timeout leaves, and its row has the number of the task, its status and the server's counts.
  A task that is not over by then is named with the request that asks for it; it is not cancelled.
- A task that failed is an error with the server's reason.
- Cancel asks the server once to cancel the task and then looks at it: the run says that it was cancelled only where the server says so, and answers the row where the task was done first.
  A write that is cancelled before it was sent says that nothing was written.
  An `update` that is cancelled while it still connects may go out up to 5 seconds later; it is then cancelled as a task like any other.
- `add` and `update` to an index that is not there are refused, since the server would make it.
  The look and the write are two requests.
  With a key that may not look at the index the write is sent, and the result says so.
- Each document has to have the index's primary key, once in a request. An id is a whole number, or a text of 1 to 511 letters, digits, hyphens and underscores; `7` and `"7"` are the same one.
- A `delete` needs `ids` or a filter that names a condition; an empty one, and one that holds an empty part, is refused.
- No request is sent a second time. One that ends without an answer says it may have been carried out.
- Where an index has an embedder of another service, the server sends it the documents that are added.
- Not written here: indexes, settings and keys.

## What the values mean

A result has a column for each field, in the order of the first document that has it; what the server says of a hit, such as `_formatted` or `_rankingScore`, stands last.
A field a document does not have is left out of its row; Studio's grid shows `NULL` there.
A result holds at most 1,000 columns.

A whole number that a JavaScript number cannot hold is shown as its digits, also inside a list or an object.
The server keeps whole numbers from -2^63 to 2^64-1; the package refuses to write a larger one.
A number with a fraction or an exponent is kept as a double, and may come back in another spelling: `-0` as `-0.0`, and on 1.60.2 `1e19` as `1e+19`.
A filter compares numbers as doubles.
A `delete` whose filter holds digits for a number beyond 2^53-1 is therefore refused, also inside a quoted text, and a read says that numbers near it match as well: name such documents in `ids`.

The reason of a failed task, and its details, are shown but for what concerns another service: a detail this package does not know is named and not shown.

## Pages

The server counts documents by their place and has no cursor.
Behind each part of `documents`, the package asks when the index was last written to.
Where that has changed, it asks in one request for the ids of the places it has passed and reads by their ids those it has not shown.
So a document that nobody changes is neither left out nor shown twice while others delete, add and replace documents.
One that is added or changed during the read may be shown or not.

- An index that is written to all the time costs one such request for each part of up to 500 documents: a read of 100,000 took about 120 MiB in place of 5.
- The ids of 100,000 documents, or 8 MiB of them, are kept.
  A longer read goes on as long as nobody writes to the index, and otherwise ends with an error.
- Two swaps of an index, there and back, give it its old time again, so a read that goes on between them does not see them.
- A key without `indexes.get` reads one answer of at most 500 documents, and needs a `limit`.

## Limits

- An answer may hold 32 MiB and 1,000,000 values, where an object with a member named by a number, such as `2024`, counts as ten, and the answers to one call of the tree or a panel 64 MiB together.
  A read asks for 500 rows at a time, and for fewer where they take more than 4 MiB together.
- The editor's text may hold 1 MiB, `limit` 10,000, `ids` 1,000, and a write 10,000 documents.
- The tree describes at most 200 indexes at once.
- A text of the server that is longer than 65,536 characters is not quoted in a message.
- A request may take 30 seconds, or less where the connection's statement timeout says so.
  4 are open at once; the cancel of a task has sockets of its own.
- For "Load more" a connection holds the last page of each result, at most 4 results and 8 MiB of memory, the newest first; the newest one is held whatever its size.
  A result it no longer holds is run again.

## Measured against live servers

`bun run live:meilisearch` starts the images the manifest names as tested, one after the other, with a key, with TLS and without a key, fills them, and checks the built bundle under Bun and under Node.js.
Its `--capture` option writes the answers the tests replay.
Not measured: Meilisearch Cloud, a server of several nodes, an embedder that is called, and versions between and after the two.

## Security notes

- The key is sent with each request, so it needs TLS outside this machine.
- It is kept out of every message, also where a server repeats it.
- An answer that holds it is not shown, if it has 16 characters or more: ordinary documents would hold a shorter one by chance.
  Where a document of an index holds it, a read that names the other fields in `fields` goes through, and the tree shows the fields of that index without their types.
  It is looked for as it is, as JSON writes it and as an address does.
- A redirect is refused, so a request goes to the configured host alone.
