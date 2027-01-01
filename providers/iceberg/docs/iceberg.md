# Apache Iceberg

This package shows the metadata of an Apache Iceberg catalog: namespaces, tables, views, schemas and snapshots.
It reads no rows.
For rows use `@libredb/provider-trino`, `@libredb/provider-duckdb`, `@libredb/provider-spark`, or StarRocks through `@libredb/provider-mysql`.

It speaks the Iceberg REST catalog protocol, and only reads.
It has been run against these catalogs:

| Catalog | Version | Path prefix | Warehouse | Sign-in | To know |
|---|---|---|---|---|---|
| The reference server of Apache Iceberg | 1.10.1 | none | none | none | It takes no notice of Warehouse. |
| Apache Polaris | 1.10.0 | `/api/catalog` | the catalog's name | OAuth, scope `PRINCIPAL_ROLE:ALL` | |
| Lakekeeper | 0.15.3 | `/catalog` | the warehouse | OAuth with Token URL, or none | It can hand out temporary storage keys with a table; the package drops them. |
| Project Nessie | 0.110.2 | `/iceberg` | the warehouse | none | It keeps one snapshot of each table; the history is in Nessie's own commits. A branch goes into Path prefix, as in `/iceberg/dev`. |
| Apache Gravitino | 2.0.0 | `/iceberg` | none | none | |
| Unity Catalog | 0.8.0 | `/api/2.1/unity-catalog/iceberg` | the catalog's name | none | Namespaces have one level, and views are not listed. |
| SeaweedFS | 4.60 | none | the table bucket | OAuth, scope `catalog`, or AWS keys | It takes no notice of a wrong Warehouse at the opening. |

Nessie, Gravitino and Unity Catalog ran without a sign-in here.
AWS Glue, Amazon S3 Tables, Databricks, Snowflake Open Catalog and Cloudflare R2 speak the same protocol and were not tried.

## Connection fields

| Key | Name in the dialog | What it does |
|---|---|---|
| `host`, `port` | Host, Port | The catalog's address. The default port is `8181`. |
| `apiPath` | Path prefix | What stands before `/v1`, such as `/api/catalog`. `/v1` is added. |
| `warehouse` | Warehouse | The catalog or the warehouse the server is asked for. Empty where it has one alone. |
| `authMethod` | Sign-in | `none`, `token`, `oauth` or `sigv4`. |
| `user` | Client ID or access key ID | For `oauth` and `sigv4`. |
| `password` | Token or secret | The bearer token, the client secret or the secret access key. |
| `sessionToken` | Session token | For temporary AWS keys. |
| `region` | Region | For `sigv4`. An AWS host names it; elsewhere `us-east-1` is used. |
| `oauthScope` | Scope | Sent with the request for a token. Empty: none is sent. |
| `tokenUrl` | Token URL | The whole address of the server that gives the tokens. Empty: the catalog's own, `/v1/oauth/tokens` behind Path prefix. |
| `schema` | Namespace | The tree begins with this one. Write a nested one with dots. |
| `allowInsecureAuth` | Send the secret without TLS | Sends the token or the secret in clear text to a host that is not this machine. |

- A token or a secret goes without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
  An AWS host is always read over TLS with its certificate checked.
- The server of Token URL is trusted by the authorities of the machine Studio runs on: the certificates of the dialog are for Host.
  An SSH tunnel carries one address, so it takes no Token URL.
- A catalog may name another address in its configuration.
  Studio stays with Host and says nothing to that one.
- A signature for AWS is made for the service the host names, `glue` or `s3tables`, and for `s3tables` on any other host.

Give the connection a role that may only list and read metadata.

## What it supports

- The tree: one level of namespaces, each with its whole name, as in `shop.eu`, and the tables and views of each with their columns.
- A source: of a table its metadata and its schema as JSON, of a view its SQL in each dialect.
  The metadata is shown without its log, and with the snapshots alone that are current or have a branch or a tag.
- For a table the actions Read Snapshots, Read Branches and Tags, Read Partitioning and Read Properties, and for a view the last one.
- "Load more" goes on where the result stopped, and Cancel ends the request.
- Health, and Test Connection with what this sign-in sees: no namespace, a list it may not read, storage keys that come with a table, a catalog without a sign-in, and one that takes any warehouse.

Agent mode and MCP are closed.

## The commands

The editor takes one command line at a time, in the words of the `pyiceberg` command where it has them, with or without `pyiceberg` in front.

| Command | What it answers |
|---|---|
| `list [<namespace>]` | the namespaces of the first level, or what stands in one: namespaces, tables and views |
| `list-views <namespace>` | the views of a namespace |
| `describe [--entity any\|namespace\|table\|view] <name>` | the facts of one thing, each in a row |
| `schema [--id <number>] <table>` | the fields of the current schema or of an older one, also those inside a struct, a list or a map |
| `spec <table>` | the fields every partitioning has had |
| `list-refs [--type branch\|tag] <table>` | the branches and the tags |
| `snapshots <table>` | the snapshots, newest first |
| `history <table>` | which snapshot was the current one, and since when |
| `properties get table\|namespace\|view <name> [<property>]` | the properties, or one of them |

```
list
list shop
describe shop.orders
schema --id 0 shop.orders
snapshots shop.orders
properties get table shop.orders write.format.default
describe 'shop."odd.name"'
```

- A name has its parts joined by dots.
  A part with another sign than letters, digits, `-` and `_` stands in double quotes, with a double quote in it written twice, and the whole name then stands in single quotes.
- `describe` without `--entity` looks for a table, then a view, then a namespace, each with a request of its own.
- `history` answers for each entry whether the table as it is now comes from that snapshot, and nothing where the snapshot is gone from the metadata.
- Numbers larger than 2^53, as the ids of snapshots are, keep every digit.

Not offered: everything that writes, `files`, and SQL.
Each is refused before anything is sent.

## What is not shown

A catalog may keep or hand out credentials of the storage, in a table's answer and in properties.
So of an answer the package keeps the members it knows and drops everything else, the `config` and the `storage-credentials` of a table before all.
It asks no catalog for storage keys.

- The value of a property is shown only where Iceberg documents its name for a table, a view, a namespace or the summary of a snapshot, as well as `owner`, `comment`, `description` and `location`.
  Of every other one the name is shown and the value is `(withheld)`, and the result counts them.
- An address with a query, a fragment or a password in it is withheld too, also where a message of the catalog quotes it.
- An answer that repeats a secret of the connection is not shown, if the secret has 16 characters or more: an ordinary text would hold a shorter one by chance.

## When something is wrong

- Catalogs word a wrong path and a wrong warehouse in many ways, so the package asks for the configuration a second time, without the warehouse or with the made-up one `studio-warehouse-check`, and compares the answers.
- A client secret that the server refused is not sent there again for ten minutes, whoever asks, and for longer after each further refusal.
  Another secret is sent at once.
- A token the catalog refuses is asked for anew once.
  No other request is sent a second time.
- A catalog can take a name that its own address does not: a server in front of it may refuse `/`, `%` or `\`.
  Such a table is listed, and opening it says so.

## Limits

- The tree asks for the namespaces below each namespace with a request of its own, up to 500 requests and 4 at once.
  A catalog with more than 499 namespaces on its first level shows that level alone; set Namespace to see those below one.
- The tree holds 10,000 namespaces, and 10,000 tables or views of one of them.
  `list` shows the first 10,000 names.
- An answer may hold 24 MiB, 750,000 values and 128 levels, which is the metadata of about 28,000 snapshots.
  `describe`, `schema`, `spec`, `list-refs` and `properties get` ask for the snapshots with a branch or a tag alone, so they read less where the catalog takes notice of that.
- The tree shows at most 5,000 columns of an object, and at most 50,000 properties, branches or partition fields of one thing are read.
- A value is cut at 262,144 characters in the grid and at 1,000,000 characters in the source.
- A name without a character, `.`, `..` and one with a control character cannot be asked for.
  The tree leaves them out, and `list` counts them.
- A catalog may join the names of namespaces with a dot, as the newest reference server does.
  There a namespace whose own name has a dot cannot be asked for.
- A request may take 30 seconds, or less where the connection's statement timeout says so, and Health 5.
- For "Load more" a connection holds 4 results at most, and only the newest of them where they take more than about 8 MiB together.

## Measured against live servers

`bun run live:iceberg` starts each of these catalogs after the other with an object store beside it, on a network without a way out, and checks the built bundle on it under Bun and under Node.js.
It sends Lakekeeper the acceptance of its terms, so whoever runs it for Lakekeeper accepts them.
Its `--capture` option writes the answers the tests replay, and `--large` and `--many` set the snapshots of the large table and the count of the namespaces.

- All requests go through a proxy that passes on none but the seven reads of the protocol the package knows and the request for a token.
- The catalog holds the same namespaces, properties, tables and metadata files before and after.
- Of the storage keys the catalogs sent, the tokens and the secrets, none is in anything the package answered.
- 10,000 snapshots are paged through to the last with one request, and every digit of every id is kept.

Not run: a catalog in the cloud, a proxy in front of one, and a server with TLS that is no test server of ours.
