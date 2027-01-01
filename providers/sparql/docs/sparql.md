# SPARQL

`@libredb/provider-sparql` reads a graph database that answers the SPARQL 1.1 Protocol.
The package has been run against Apache Jena Fuseki 6.4.0, Eclipse RDF4J 6.1.0, Oxigraph 0.5.14, QLever 0.7.0 and Virtuoso Open Source 7.2.17, and what this document says of a server was measured there.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The server, or the gateway in front; the dialog splits a pasted `https://` address into its parts and takes none with a path. |
| `port` | Default `3030`. |
| `apiPath` | The path of the query endpoint, which is required. |
| `user` | For a server or a gateway with a user name; it needs a password. |
| `password` | The password of that user, or without `user` a bearer token. |
| `allowInsecureAuth` | Sends the password or token without TLS to a host that is not this machine. |

A password or token crosses the network without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
The sign-in is HTTP Basic or a bearer token; HTTP Digest is not spoken.
The certificate is checked against the host it is for, through an SSH tunnel too.

| Product | Port | Query path | A time limit of 30 seconds |
|---|---|---|---|
| Apache Jena Fuseki | 3030 | `/<data set>/query` | `?timeout=30` |
| Eclipse RDF4J | 8080 | `/rdf4j-server/repositories/<repository>` | `?timeout=30` |
| Oxigraph | 7878 | `/query` | it has none |
| QLever | the one it was started with | `/` | `?timeout=30s` |
| Virtuoso Open Source | 8890 | `/sparql` | `?timeout=30000` |

Behind the path may stand `timeout=` and `infer=`, each once, which go out beside every query; any other parameter is refused.
A connection asks the server one question when it opens, so a wrong sign-in or a wrong path is told by Test Connection.
`infer=false` leaves out what RDF4J inferred.
A server may hold its own limit below the one that is asked for.

## What a text may be

A text is one `SELECT`, `ASK`, `CONSTRUCT` or `DESCRIBE` behind its `BASE` and `PREFIX` lines, and goes to the server unchanged: no limit and no prefix is added.
It is read by its words before it is sent, on every connection, and what the package does not know is refused, with a sentence that says how to write it.

- An update, such as `INSERT` or `DELETE`, is not sent.
- `DEFINE` takes `input:default-graph-uri`, `input:named-graph-uri`, `input:inference` and `input:same-as`.
- Code of the server called by an address under `sql:` or `java:` is not sent, and of the built-in functions under `bif:` only `contains`, `st_intersects`, `st_within`, `st_contains`, `st_distance`, `st_point`, `st_geomfromtext`, `st_x`, `st_y`, `dateadd`, `datediff`, `datestring`, `upper` and `lower`.
- A `<` with no blank behind it is refused where servers differ in whether an address begins there: write `?a < ?b`.
- An escape of a plain character, such as `\u0041`, is refused: write the character.
- A backslash inside an address between `<` and `>`, such as in the escape `\u00e9`, is refused, since servers differ in how they read it: write the character itself.
- Behind a language tag, `--` and a letter is refused unless it is the direction `--ltr` or `--rtl`: write a blank in front of a minus.
- A relative address that holds `#` or `'` is refused: write the whole address with its scheme, or a prefix.
- A function is called by its whole address or a prefixed name: a relative one, such as `<f>(1)`, is refused where no `BASE` makes it whole.
- A prefix may not begin with `service`.

An ordinary connection sends `SERVICE`, with which the **server** calls another host, from its own place in the network.
It also sends a call of a function that somebody added to the server, which does what its writer chose.

A read-only connection refuses both.
It takes a call by an address only for the functions of XML Schema, XPath, GeoSPARQL and Jena, and the built-in ones named above.
In these places it also refuses a list behind a property that is written as an address, such as `ex:list (1 2)`: write the list out, or use an ordinary connection.
A property alone is not looked at, and a server may compute one.

## Rows

| Query | Columns |
|---|---|
| `SELECT` | its variables |
| `ASK` | `answer`, true or false |
| `CONSTRUCT`, `DESCRIBE` | `subject`, `predicate`, `object`, `type` |

- An address is its text, a blank node is `_:` and its name, and a variable without a value is empty.
- A number is a number of the table where that has the same value, and the server's text otherwise, as for `9007199254740993` or `INF`.
  So its value is kept and its spelling is not: `1.50` is shown as `1.5`.
- Every other value is the text the server sent, a date among them.
- The language and the data type of a value are not in a table of `SELECT`: ask for them with `LANG(?o)` and `DATATYPE(?o)`.
  In one of `CONSTRUCT` the column `type` holds the data type, or the language as `@en`, and is empty for a plain text.
- A triple in the place of a value is written as `<<( s p o )>>`.
- The type of a column is that of its values in the first 100 rows, and `mixed` where they differ.

### Pages

Studio reads a result page by page, and each page is the whole query again, whose rows before the page are read and dropped.
A late page so costs the server and the network what all the rows before it cost: of 288,720 rows the last page came after 1.5 to 14 seconds, by the server.
The memory Studio needs does not grow with it.

- Without `ORDER BY` a server may choose another order for the next page, as RDF4J does for the rows of a `GROUP BY`.
  For such a query each page behind the first says so.
  Write an `ORDER BY` that tells every row from the next, for pages that fit together.
- `RAND()`, `UUID()`, `STRUUID()`, `NOW()` and `BNODE()` have new values on each page.
- Data that changes between two pages can show a row twice or not at all.
- Where the server states a most number of rows, or answers with a part of them, every page says so.

Virtuoso ends a query at its time limit with the rows it has by then.
The result then says that rows are missing, and that a count or a sum is of a part alone.
An answer that breaks off is an error that repeats the server's words, behind the rows that came.

## Graphs

The tree shows the default graph and each named graph, and in each the classes its subjects have, the largest first.
What a query without `GRAPH` reads is the server's choice: on Fuseki and Oxigraph the triples in no named graph, on RDF4J, QLever and Virtuoso those of every graph.
On Oxigraph `DESCRIBE` reads the default graph alone.

- A graph without a triple is not shown.
- A graph the sign-in may not read can look like an empty one: Virtuoso names it and answers every query of it without a row.
- At most 1,000 graphs and 1,000 classes of a graph are shown, and the tree says when there are more.
- The number beside a class counts how often the class is given to a subject, so where a query reads several graphs at once it can be higher than "Count Subjects".
- The columns of a class are the properties of 100 of its subjects, with the types of their values, so a rare one may be missing.
  At most 1,000 pairs of a property and a type are read.
- A click writes a query of 500 triples of the class's subjects, and "Count Subjects" one that counts them.
- A query of the tree has 10 seconds.
  Where that is too little, the tree says so, and the same query can be written in the editor.

## Cancel

- A query whose rows come already is cancelled: the connection is closed, and the server stops.
- One that has sent nothing yet may go on: the request is closed, and all five servers worked on.
  The result says so.
  Give the connection a `timeout=` to bound that.

Studio's own time limit for a query ends one in the same way.

## Limits

- A text may hold 1 MiB.
- A row may hold 16 MiB, a result 1,000 columns, and what stands beside the rows 1 MiB.
- One row, or what stands beside the rows, may have 100,000 parts.
- A triple that is a value may nest 8 deep.
- An answer to the tree or to an `ASK` may hold 4 MiB.
- A connection has at most 6 requests out at once.
- A server's words are shown up to 400 characters.

There is no panel, since the protocol has no figures of the server.
Agent mode and MCP are closed.

## Security notes

- The password or token is sent with every request, so it needs TLS.
  A message of the server that holds it is not shown.
- A redirect is refused, so the package calls the configured host alone.
- What a server may reach with `SERVICE` is set at the server, and so is what a sign-in may read.
  A read-only connection bounds what this package sends, and is no right at the server: give the connection a user who may only read.
- The package asks with `POST` and its text in the field `query`, which the protocol keeps apart from `update`.
- A message of the server is shown in its own words, which can hold an address inside its network.
- A graph is shown as it is, and can hold personal data.

## Live check

`bun providers/sparql/tests/live/sparql-live.ts` starts each server in a container of its own, with a gateway in front, and runs the built bundle under Bun and under Node.js.
A product's name behind the command runs that one alone.
It compares 300 random queries with a small reader of its own, and where the two differ with the server's direct answer.
