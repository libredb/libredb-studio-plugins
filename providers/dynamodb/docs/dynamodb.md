# Amazon DynamoDB

`@libredb/provider-dynamodb` reads and edits the tables of Amazon DynamoDB, and of the servers that speak its API, over that API: JSON requests and PartiQL, signed with an access key.
The package has been run against DynamoDB Local 3.3.2 and ScyllaDB 2026.4.2 (Alternator) and not against AWS yet: what this document says about AWS comes from AWS's documentation.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The endpoint, such as `dynamodb.eu-west-1.amazonaws.com`; the dialog splits a pasted `https://` address into its parts. |
| `port` | Default `443`; DynamoDB Local and Alternator serve on `8000` unless configured otherwise. |
| `user` | The access key ID; on ScyllaDB the role's name. |
| `password` | The secret access key; on ScyllaDB the role's `salted_hash`. |
| `sessionToken` | Only for temporary credentials; it expires with them. |
| `region` | The region requests are signed for. |
| `allowInsecureAuth` | Connects without TLS to a host that is not this machine. |

An AWS host names its region, so `region` is read from it, and one that says another is refused.
Any other server is signed for `us-east-1` where `region` is empty; DynamoDB Local and Alternator take every region.
A host name of an AWS endpoint, in any AWS partition, is reached only over TLS with its certificate checked, whatever the other fields say.
Another host is reached without TLS only on this machine, through an SSH tunnel, or with `allowInsecureAuth`.
The certificate is checked against the host it is for, through an SSH tunnel too.
Credentials are the ones entered: no environment variable, profile, instance role or single sign-on of Studio's server is read.

## The key's permissions

For AWS, this policy is enough to read; name your own region, account and tables:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["dynamodb:ListTables", "dynamodb:DescribeLimits"],
      "Resource": "*"
    },
    {
      "Effect": "Allow",
      "Action": [
        "dynamodb:DescribeTable",
        "dynamodb:DescribeTimeToLive",
        "dynamodb:GetItem",
        "dynamodb:Query",
        "dynamodb:Scan",
        "dynamodb:PartiQLSelect"
      ],
      "Resource": "arn:aws:dynamodb:eu-west-1:123456789012:table/*"
    }
  ]
}
```

Writing takes `PutItem`, `UpdateItem` and `DeleteItem`, and for PartiQL `PartiQLInsert`, `PartiQLUpdate` and `PartiQLDelete`.
A key without `ListTables` still connects: the tree says why it is empty, Test Connection says so too, and the editor reads the tables the key may read.
Without `Scan`, a table shows its declared attributes alone; without `DescribeTimeToLive` or `DescribeLimits`, only the part each fills is missing.
`ListTables` names every table of the account in the region, also those the key may not describe.
Such a table stands in the tree, and opening it shows the refusal; the tables panel and the description of all tables leave it out, and are refused only where the key may describe none.

On ScyllaDB, `GRANT SELECT` on a table's keyspace is enough to read it.
Every role there may list and describe every table.

## What it supports

- The tree: the tables, by name, at most 10,000.
  A table shows its partition key, its sort key, its indexes, and its other attributes.
  DynamoDB declares the attributes of keys alone, so the others come from a sample of at most 20 items and are marked as sampled.
- A table's source: the server's own description of the table and of its time to live, as JSON.
  A description is shown without indentation where indenting it would take more than 1,000,000 characters, and one longer than that is cut there.
- A click on a table opens a `Scan` with a limit of 50; the generated query is a `Query` on its partition key with a placeholder for the value.
- The editor: one JSON request or one PartiQL statement, below.
- "Load more" goes on from the key where the result stopped, and Cancel ends the request that is out.
- Health, an overview with the number of tables and the account's capacity limits, and the tables with their items and sizes.
  The tables panel shows the first 100 tables by name.
  AWS updates item counts and sizes about every six hours, so they lag behind; ScyllaDB states no item count.

Agent mode and MCP are closed.

## The JSON request

```json
{
  "Query": {
    "TableName": "Orders",
    "KeyConditionExpression": "customer = :c",
    "ExpressionAttributeValues": { ":c": { "S": "c1" } }
  }
}
```

One operation, with the members the API reference gives it: `GetItem`, `Query`, `Scan`, `PutItem`, `UpdateItem` or `DeleteItem`.
A number in an attribute value is written as a text, `{"N": "12"}`: a JSON number anywhere but in `Limit`, `Segment` and `TotalSegments` is refused, since it could lose digits.
A server ignores a member it does not know, so `Limits` in the place of `Limit` would read the whole table; the package refuses such a member, a member written twice, and the older ones that expressions replaced, such as `ScanFilter`.
`"Select": "COUNT"` in a `Query` or a `Scan` answers one row, added up over the pages.

## PartiQL

One statement that starts with `SELECT`, `INSERT`, `UPDATE` or `DELETE`, sent as it is written, of at most 8,192 characters.
The word decides whether the statement writes, so a text whose first word is in doubt is refused on every connection: a comment inside a comment, or a line comment ended by anything but a line feed.
A name with a dot or a hyphen, and a reserved word, needs double quotes: `SELECT * FROM "shop.Orders-2026"`.
A table and its index are each quoted: `SELECT * FROM "Orders"."byStatus"`.
A `SELECT` without the partition key in `WHERE` reads the whole table.
ScyllaDB's Alternator has no PartiQL, and the refusal shows the JSON form in its place.

## Writes

- `PutItem`, `UpdateItem`, `DeleteItem`, `UPDATE` and `DELETE` ask for confirmation in Studio.
  `INSERT` does not, since it refuses an item that is already there; `PutItem` replaces one.
- Each changes one item. There is no batch, no transaction, and no request that makes, changes or drops a table.
- On a read-only connection every write is refused before it is sent.
- A write answers one row, `Accepted`, unless it asks for more: `"ReturnValues": "ALL_OLD"` or `RETURNING ALL OLD *` shows what a delete removed.
  Deleting an item that is not there is accepted too, so this is how to tell.
- No request is sent a second time. A write that ends without an answer says it may have been carried out.

## What the values mean

| Type | Cell |
|---|---|
| `S` | text |
| `N` | a number, or its text where a number would lose digits: DynamoDB keeps 38 |
| `B` | bytes, or the text as the server sent it where that is not base64 |
| `BOOL`, `NULL` | true or false, null |
| `M`, `L` | a document, with every number's own digits |
| `SS`, `NS`, `BS` | a list, in the server's order; the members of `BS` as base64 |

Inside a document or a set a binary is the text the server sent.
ScyllaDB keeps it there as it was written, base64 or not.
A value whose type or shape the API does not have, which ScyllaDB can keep too, is shown as its JSON; where it holds a number that is not written as a text, the read is refused, since digits may be lost: name the attributes to read in `ProjectionExpression` or the `SELECT` list.

An attribute an item does not have is left out of its row; Studio's grid shows `NULL` there, as it does for the type `NULL`.
The columns are the attributes of the items in the server's first answer, by name; a later answer adds its new ones after them.

## What a read costs

DynamoDB bills what a request evaluates and not what it answers, so the package sends a request only for rows that Studio asks for, and the first one asks for no more items than the page holds.
Opening a table in the tree evaluates up to 20 of its items each time, for the sampled attributes.
A filter does not make a read cheaper: one that matches nothing sends up to 32 requests, each of up to 1 MB of items, before the first row.
Where a run took more than one request, or evaluated more items than it answered, the result says how many, and the read units where the server states them.
DynamoDB Local states none for PartiQL, and ScyllaDB none for `Query` and `Scan`.

## Limits

- One run sends at most 32 requests and says where it stopped.
- An answer may hold 16 MiB, and the answers to one call of the tree or a panel 32 MiB together: 10,000 names and 1,000 descriptions of tables with 20 indexes each take about half of it.
- An answer read whole, as one with a `Limit` of its own, may make 10,000,000 cells: its items times their different attributes.
- DynamoDB ends a page at 1 MB; a page of Alternator went up to 6 MB on a small table.
- A result holds at most 1,000 columns.
- A request may take 30 seconds, less where the connection's statement timeout says so, and 4 are open at once.
- For "Load more" a connection holds the last page of each result, for at most 4 results and 8 MiB together, the newest first; the newest one is held whatever its size.
  A result it no longer holds is run again.
  A page already read is not held any more, so of two tabs with the same statement the one that stands behind runs it again.

## Measured against live servers

`bun run live:dynamodb` starts the two images the manifest names as tested, one after the other, fills them, and checks the built bundle under Bun and under Node.js.
Its `--capture` option writes the answers the tests replay.
With `DYNAMODB_LIVE_AWS=1` and the caller's own `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION` and, for temporary credentials, `AWS_SESSION_TOKEN`, it also runs the checks that only read against AWS, where it creates and writes nothing.
Not measured: AWS, DynamoDB Accelerator, an endpoint of a VPC, and throttling.

## Security notes

- The secret access key signs each request on Studio's server and is never sent.
  A session token is sent with each request, so it needs TLS.
- The secret key and the session token are kept out of every message, also where a server repeats them.
- A refusal of a key does not repeat the server's text, which can hold the signed request.
- A redirect is refused, so a request goes to the configured host alone.
