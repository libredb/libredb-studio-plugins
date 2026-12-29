# Amazon Athena

This package has not been run against Amazon Athena yet.
What this document says about Athena was read in AWS's documentation, whose pages are named beside it; what it says was measured was measured on the server named there.
`@libredb/provider-athena` runs SQL on Amazon Athena and shows the databases of the AWS Glue Data Catalog, over Athena's own API: JSON requests, signed with an access key.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The regional endpoint, such as `athena.eu-west-1.amazonaws.com`; the dialog splits a pasted `https://` address into its parts. |
| `port` | Default `443`. |
| `user` | The access key ID. |
| `password` | The secret access key. |
| `sessionToken` | Only for temporary credentials; it expires with them. |
| `region` | The region requests are signed for. |
| `workgroup` | The workgroup statements run in; `primary` where it is empty. |
| `outputLocation` | An S3 address the results are written to, for a workgroup without a location of its own. |
| `database` | The database a table name without one is looked up in. |
| `allowInsecureAuth` | Connects without TLS to a host that is not this machine. |

An AWS host names its region, so `region` is read from it, and one that says another is refused.
Of the AWS addresses only Athena's are taken: `athena.<region>`, `athena-fips.<region>` and the VPC endpoint of Athena, in every AWS partition.
Any other AWS address is refused, since the host decides who gets the session token.
An AWS host is reached only over TLS with its certificate checked, whatever the other fields say.
Another host is reached without TLS only on this machine, through an SSH tunnel, or with `allowInsecureAuth`; it is signed for `us-east-1` where `region` is empty.
Credentials are the ones entered: no environment variable, profile, instance role or single sign-on of Studio's server is read.

The workgroup must be enabled and run on Athena engine version 3.
One on Athena's DuckDB engine is refused, since its SQL and its results have another form.
A workgroup that enforces its settings, or lets Athena manage the results, takes no location from a client, so the one entered is not sent; Test Connection says so.

## What is billed

- **A statement** is billed by the bytes it scans, at least 10 MB for each ([pricing](https://aws.amazon.com/athena/pricing/)).
  In a workgroup with [reserved capacity](https://docs.aws.amazon.com/athena/latest/ug/capacity-management.html) the capacity is billed and the scanned data is not.
  A cancelled statement is billed for what it had scanned, a failed one is not, and a DDL statement is free.
  Studio adds a `LIMIT` to a read, and nothing promises that a `LIMIT` lessens the scan.
  The result says how much was scanned.
- **A click on a table or a view in the tree is a statement** too: Studio opens its first 50 rows with `SELECT *`, which reads every column.
  So is "Generate Count Query" once it is run.
  To look at a table's columns without a statement, open its row by the arrow, or choose "View Source".
  The column profile is not offered, since it scans the whole table.
- **A limit** on what one statement may scan is set in the workgroup ([control limits](https://docs.aws.amazon.com/athena/latest/ug/workgroups-setting-control-limits-cloudwatch.html)).
  Test Connection says where there is none.
- **Everything else runs no query**: the open, Test Connection, the lists and columns of the tree, a table's source, health, the panels, and the questions and the stop that go with a statement.
  The tree is still not free without end: its calls count as requests of the AWS Glue Data Catalog, which AWS bills beyond a number that is free each month ([AWS Glue pricing](https://aws.amazon.com/glue/pricing/)).
- **S3** bills the results in your bucket as it bills any object, and Athena does not delete them.
  A rule of the bucket's lifecycle can.
  Results a workgroup lets Athena manage cost no storage.

One page of rows is one statement: "Load more" is not offered, since it would be a second statement, billed as the first, over rows in no fixed order.
Ask for more rows with a higher limit.

## What is written to S3

Athena writes the result of every statement to the result location, a `SELECT` on a read-only connection too ([query results](https://docs.aws.amazon.com/athena/latest/ug/querying-finding-output-files.html)).
A workgroup with [managed query results](https://docs.aws.amazon.com/athena/latest/ug/managed-results.html) has no such location: Athena keeps the results in storage of its own and deletes them after 24 hours.
With a location the key needs the right to write there, and whoever may read that place can read the results.
Where the results are not managed and neither the workgroup nor the connection has a location, every statement fails, and Test Connection says so.

## The key's permissions

This policy is enough to read; name your own region, account, workgroup, databases and buckets:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "athena:GetWorkGroup",
        "athena:StartQueryExecution",
        "athena:GetQueryExecution",
        "athena:GetQueryResults",
        "athena:StopQueryExecution",
        "athena:ListQueryExecutions",
        "athena:BatchGetQueryExecution"
      ],
      "Resource": "arn:aws:athena:eu-west-1:123456789012:workgroup/studio"
    },
    { "Effect": "Allow", "Action": "athena:ListDataCatalogs", "Resource": "*" },
    {
      "Effect": "Allow",
      "Action": [
        "athena:GetDataCatalog",
        "athena:GetDatabase",
        "athena:ListDatabases",
        "athena:ListTableMetadata",
        "athena:GetTableMetadata"
      ],
      "Resource": "arn:aws:athena:eu-west-1:123456789012:datacatalog/AwsDataCatalog"
    },
    {
      "Effect": "Allow",
      "Action": [
        "glue:GetDatabase",
        "glue:GetDatabases",
        "glue:GetTable",
        "glue:GetTables",
        "glue:GetPartition",
        "glue:GetPartitions",
        "glue:BatchGetPartition"
      ],
      "Resource": [
        "arn:aws:glue:eu-west-1:123456789012:catalog",
        "arn:aws:glue:eu-west-1:123456789012:database/*",
        "arn:aws:glue:eu-west-1:123456789012:table/*/*"
      ]
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:ListBucket"],
      "Resource": ["arn:aws:s3:::my-data", "arn:aws:s3:::my-data/*"]
    },
    {
      "Effect": "Allow",
      "Action": [
        "s3:GetBucketLocation",
        "s3:GetObject",
        "s3:ListBucket",
        "s3:ListBucketMultipartUploads",
        "s3:ListMultipartUploadParts",
        "s3:AbortMultipartUpload",
        "s3:PutObject"
      ],
      "Resource": ["arn:aws:s3:::my-results", "arn:aws:s3:::my-results/*"]
    }
  ]
}
```

It was put together from AWS's example policies for [workgroups](https://docs.aws.amazon.com/athena/latest/ug/example-policies-workgroup.html), [data catalogs](https://docs.aws.amazon.com/athena/latest/ug/datacatalogs-example-policies.html) and [S3](https://docs.aws.amazon.com/athena/latest/ug/s3-permissions.html), and has not been tried.
A right that is missing is named by the call that needs it: "This key may not list tables. Allow athena:ListTableMetadata and glue:GetTables."
A key without `athena:GetWorkGroup` still connects, and Test Connection says that the workgroup's limits are unknown.
A key without `athena:StopQueryExecution` cannot cancel: the statement goes on and may be billed, and the message says so.

## What it supports

- The tree: the data sources, their databases, and the tables and views of each with their columns, those a table is partitioned by last.
  It lists at most 1,000 data sources, 5,000 databases and 10,000 tables of a database.
- A table's source: Athena's own description of the table with its location, format and properties, as JSON.
  The statement that makes it is the answer of `SHOW CREATE TABLE` or `SHOW CREATE VIEW`, which you run in the editor.
- The editor: one statement at a time, as it is written but for a `;` at its end, of at most 262,144 bytes.
  Four statements of a connection run at once.
- Cancel, below.
- Health, an overview of the workgroup, the statements that run now and the slowest of the last ones.

Agent mode and MCP are closed, and there is no plan button, no bound parameter, no transaction and no row edit.

### Data sources that are not opened

A data source of the type `GLUE` is opened.
One that reaches another system through a Lambda function or an own Hive metastore stands in the tree and is not opened: its list is made by that function, which AWS bills.
Query it by its name: `SELECT * FROM "<data source>"."<database>"."<table>"`, which runs the function too.

### The panels

The panels show the last 50 statements of the workgroup, with their text.
They are the statements of everyone who uses the workgroup, whatever program sent them, and Athena keeps them for 45 days ([recent queries](https://docs.aws.amazon.com/athena/latest/ug/queries-viewing-history.html)).
A text of a statement may hold values that its author would not show to everyone: give each team a workgroup of its own.
Athena names no user of a statement, so none is shown.

## Cancel

Cancel, a time that runs out and a closed connection stop the statement by its id.
Athena takes the stop first and ends the statement later, so Studio says "cancelled" only when Athena states the statement as cancelled, or when it was never sent.
It waits up to 9 seconds for that.
After them the message says that the stop was not confirmed, with the statement's id, and the package goes on trying for a moment behind it.

- A statement that ended before the stop arrived is not cancelled: its rows are shown.
- Where the start of a statement got no answer, it is sent once more under the same token, which Athena takes for the same statement ([StartQueryExecution](https://docs.aws.amazon.com/athena/latest/APIReference/API_StartQueryExecution.html)).
  Where that gets no answer either, the message says that the statement may be running and billed: look at the workgroup's recent queries before you send it again.
- A cancel while rows are read ends the reading; the statement itself was over.

## Read-only connections

Athena has no read-only session, so the package reads each statement and refuses what it cannot tell is a read, before it is sent.

- `SELECT`, `WITH`, `VALUES`, `TABLE`, `SHOW`, `DESCRIBE` and `EXPLAIN` of one of these pass; every other first word is refused, `UNLOAD` and `MSCK` among them.
- So is a second statement behind a `;`, and a word that only a write needs, such as `INSERT`, anywhere outside quotes.
- So is a table function, `TABLE(...)`: it can hand its text to another system.
- So is a text that two readers of SQL take apart differently: a comment inside a comment, a `$` or a backslash outside a text, a backtick in a query.
  A text with a backslash in quotes is read twice, once with the backslash as a character and once as an escape, and passes where both read the same kind of statement.
  Where such a text is refused, as one with `split(a, '\')` twice is, write `chr(92)` for the backslash.
  Athena reads DDL and queries with two readers, and does not say which one gets a text.

The rules were measured on Trino 440 and 476, on which nothing the package let through wrote.
Athena's engine version 3 is based on Trino, and AWS does not say on which release.

What this does not do:

- **It does not keep Athena from writing the result to S3**, and a read is billed as "What is billed" says.
- A view can hold a table function or a function that runs a Lambda, and only the view's name is in the statement.
- A read of a data source that is not `GLUE` runs its Lambda function.

For a guarantee use a key whose policy writes nowhere but to the results, as the one above.

## What the values mean

Athena answers every value as a text and names its type.

| Type | Cell |
|---|---|
| `tinyint`, `smallint`, `integer`, `bigint` | a number, or its text where a number would lose digits |
| `real`, `double` | a number; `NaN` and the infinities as their text |
| `boolean` | true or false |
| `decimal` | text, with every digit; the column names its precision and scale |
| every other | the text Athena sent, dates, times, `array`, `map`, `row` and `varbinary` among them |

A value that does not fit its type is shown as its text.
A value that is missing is null, and an empty text is an empty text.
Athena sends the names of the columns as the first row of a query's result; that row is left out where every cell is its column's name.

## Limits

- A page of a result may hold 32 MiB, of at most 1,000 rows; a larger one is refused: select fewer or narrower columns.
- A result or a table may have 100,000 columns, and a page of a result 3,000,000 cells.
- The descriptions of all tables of a database end at 32 MiB, and the answer says how many it holds.
- A request may take 30 seconds. Four may be open for the statements, one for each, and four for everything else.
- A request that Athena throttles is sent again after 250 ms, 500 ms and 1 s, and then fails.

## Checked against a stand-in

`bun run live:athena` starts the MiniStack image the manifest names and checks the built bundle under Bun and under Node.js, then prints the answers of the API as they came.
MiniStack is a stand-in for the API: it runs another engine's SQL, checks no signature and keeps no token, so what passes there says nothing about Athena.
With `ATHENA_HOST`, `ATHENA_ACCESS_KEY_ID`, `ATHENA_SECRET_ACCESS_KEY`, `ATHENA_WORKGROUP` and `ATHENA_DATABASE` set, and `ATHENA_SESSION_TOKEN` and `ATHENA_OUTPUT_LOCATION` where they are needed, it then asks Athena itself; no statement of it reads a table, it creates and drops nothing, and it sends no statement where the workgroup has no scan limit.
Not measured: Amazon Athena, a VPC endpoint, a data source that is not `GLUE`, and throttling.

## Security notes

- The secret access key signs each request on Studio's server and is never sent.
  A session token is sent with each request, so it needs TLS.
- The secret key and the session token are kept out of every message, also where a server repeats them.
- A redirect is refused, so a request goes to the configured host alone.
