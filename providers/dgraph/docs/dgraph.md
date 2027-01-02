# Dgraph

`@libredb/provider-dgraph` runs queries in DQL, the query language of Dgraph, and shows each node as a row.
It has been run against Dgraph 24.1.9 and 25.5.2, its users and namespaces against 25.5.2.
It writes nothing: a text of the editor goes to `/query` with `ro=true`, where Dgraph takes no mutation, and the only other requests are the sign-in and the three that read the server's health, its figures and the sizes of its predicates.
It speaks the HTTP port of an Alpha, neither gRPC nor GraphQL.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The Alpha, or the proxy in front of it. |
| `port` | The HTTP port of the Alpha, `8080` by default. `9080` is its gRPC port and `6080` belongs to Zero. |
| `user` | The user, where the server has access control lists. Leave it empty elsewhere. |
| `password` | The password of the user. Without a user it is a token. |
| `tenant` | The number of the namespace the user is in, called Namespace in the dialog. Empty is `0`. |
| `apiPath` | What stands before `/query` in the address, such as `/graph` behind a proxy. It may not hold `/mutate`. |
| `allowInsecureAuth` | Sends the password or the token without TLS to a host that is not this machine. |

There are three ways to sign in:

- With a user and a password, for a server with `--acl`. The token Dgraph gives for them stays in memory and is asked for anew when it ends.
- With a token alone, for a server with `--security "token=..."` or for a proxy. It is sent as `X-Dgraph-AuthToken` and as a bearer token.
- With nothing.

A server that asks for its security token at the sign-in of a user cannot be reached with both.

A password or a token without TLS is refused, unless it goes to this machine, through an SSH tunnel, or `allowInsecureAuth` is set.
A connection without a sign-in may go without TLS, and then what the store holds crosses the network in clear text too.
An SSL mode that checks the certificate holds it against the host the connection is for, through an SSH tunnel as well.

## The account

With access control lists, make a user for Studio in a group that has read on the predicates it should see, and nothing else.
The package sends no write, and a user who cannot write does not have to trust it in that.

Dgraph leaves out what a user may not read and does not say so.
So a store with no readable predicate looks empty, and Test Connection says that there is nothing to read.
Give the group read on `dgraph.type` too: a click on a type asks for it, and says so each time it may not be read.

## Queries

A text is sent as it stands, and the editor sends one query at a time.
It may have several blocks:

```text
{
  older(func: ge(age, 40), orderasc: name, first: 20) { uid name age }
  films(func: has(title), first: 20) { uid title }
}
```

`schema {}` and `schema(pred: [name]) { type index }` read the schema.
A query with variables is written with their values, as in `query q($age: int = 40) { ... }`.

A text may have 256 KiB.
A query is stopped after the time the connection sets, 60 seconds where it sets none, and the limit of the server's own operator stays as it is.
A cancel closes the request, and Dgraph ends the query then: at once while it looks for nodes, but a calculation or an answer it has begun it finishes first.

A fault in a text is shown with its line and column as the editor counts them.

## Rows

Each element of a block is a row, and each name in it a column.
A node that lacks a name leaves the cell out; Studio's grid shows `NULL` there.

- With more than one block, the first column is `block` and says which one a row is from. Where a node has a field of that name too, the field is `block (2)`.
- `uid` stands in front of the other fields, and these in the order the rows bring them. Fields of `expand` stand by their names.
- The nodes of an edge are a list in the cell of their edge.
- The groups of a `@groupby` at the root of a block are its rows.
- A whole number that a JavaScript number cannot hold is shown with all its digits, and a `bigfloat` as Dgraph writes it.
- A predicate of the type `password` has no value in an answer.

One name may come twice in a node with two values, as in `{ name: age name@* }`.
Such an answer is refused, since one of the two would be lost: give one of them another alias.

| Bound | |
|---|---|
| one row | 16 MiB, and 250 levels |
| one result | 1,000 columns |
| a list or an object with very many parts | shown as its text |

`expand(_all_)` of a type with more than 1,000 fields is over the bound of the columns.
Open such a type with Generate Query, which names its first 20 fields, and change them to those you need.

## Pages

Studio reads a result page by page.
A page behind the first is the query once more, with the rows before it passed over, so the query is the same text on each page.
Without an order Dgraph gives nodes by their `uid`.
What is written between two pages can move a row from one to the other.

## What a result says

- **That Dgraph cut a list.** An ordered block or edge without `first` ends after 1,000 nodes, and Dgraph does not say so. The result does where such a list, a count or the figures of the query come to exactly 1,000, so it may also say it where there were just 1,000. An order inside of a block with `@groupby`, or in a `var` block whose nodes are filtered afterwards, cannot be seen this way. Write `first:` to get more, or to have no doubt.
- **That names are not known.** Dgraph answers nothing for a predicate that nobody declared and for one the user may not read, and no error. The names of a query are asked for with `schema(pred: [...])` before its first page, and those that do not come back are told. In a filter, a name that nobody declared finds nothing, and one the user may not read is left out, so there may be more rows than the filter says.
- **That an offset needs a `first`.** Dgraph is sure to keep to the `offset` of a block of `has()` only beside a `first`. Without one the block can give all of its nodes, or none. Write `first:` beside the offset.

Names reached by `expand` are not checked, and of a query with more than 200 names the first 200 are.

## The tree

| Kind | What it lists |
|---|---|
| Types | the types, with their predicates as fields |
| Predicates | every predicate with a value |
| Edges | every predicate of the type `uid`, which leads to nodes |

Dgraph's own types and predicates, whose names begin with `dgraph.`, are left out.
A field that this user may not read, or that nothing declares, says `not readable or not declared`.
An index is listed by its tokenizer, as in `name (term)`, and `@reverse`, `@count`, `@upsert` and `@unique` as `friend @reverse`.

A click on a type reads 100 nodes of it with every field and 10 nodes of each edge.
Show Nodes on a predicate or an edge reads 100 nodes that have it, and Count Nodes counts them.
A type finds the nodes whose `dgraph.type` names it, so nodes that were written without one are found by a predicate alone.
The tree lists up to 10,000 names of a kind.

## Monitoring

| Panel | What it shows |
|---|---|
| Overview | the version, the time since the start, the number of types and predicates, the memory in use, the queries at work and the free disk |
| Types | the sizes of the 100 predicates that take the most room, of the connection's namespace |

A figure that the server or a proxy in front of it does not give is left out.
Dgraph measures the sizes every 5 minutes, and only of predicates large enough to fill a file, so a young or small store has none.
With access control lists only a guardian may read them.

## Masking

Studio masks a column by its whole name, so its built-in rules reach the predicate `email`.
They do not reach `User.email`, as Dgraph's GraphQL names the field `email` of the type `User`, nor `email@en`, the same field in one language.
An administrator who wants those masked adds a rule with this pattern for each such word:

```text
(.*\.)?email(@.*)?
```

No rule by name reaches a field of a child, since the children of a node are one cell under the name of their edge, and none reaches a field that a query gives another name with an alias.
So masking hides what is on a screen and is no right.
What a user must not see belongs out of the reach of the user in Dgraph, with access control lists.

## Not offered

Mutations, changes of the schema, GraphQL, and a plan of a query are not part of the package, and agent mode and MCP are closed for it.
