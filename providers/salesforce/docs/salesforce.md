# Salesforce

This package has not been run against Salesforce yet.
What this document says about Salesforce was read in its documentation on 2026-12-30, whose pages are named beside it; what the package does was tried on a server scripted from that documentation, which says nothing about Salesforce itself.
`@libredb/provider-salesforce` reads the records of an org with [SOQL](https://developer.salesforce.com/docs/platform/salesforce-soql-sosl/guide/sforce-api-calls-soql-select.html) over the REST API, version 67.0, and writes nothing.

## Connection fields

| Key | What it does |
|---|---|
| `host` | My Domain, the address of the org, such as `mycompany.my.salesforce.com`. An address copied from the browser works too. |
| `user` | The Consumer Key of an external client app. |
| `password` | The Consumer Secret of that app. |

Credentials are the ones entered: no environment variable, profile or configuration file of Studio's server is read.

### Hosts

The secret and every token go to the My Domain that was entered and to no other address, over HTTPS with the certificate checked, and no field lifts that.
The Lightning and the Setup address of an org, `<name>.lightning.force.com` and `<name>.my.salesforce-setup.com`, are read as its My Domain, and so is the address of a sandbox or another [partition](https://help.salesforce.com/s/articleView?id=xcloud.domain_name_url_format_changes_enable_enhanced), such as `<name>--dev.sandbox.my.salesforce.com`.

Not taken are `login.salesforce.com` and `test.salesforce.com`, which have no sign-in of this kind, the addresses of the service in China and of Government Cloud Defense, a proxy with a name of its own and an SSH tunnel.
A redirect is not followed: a My Domain that was renamed answers with one, and the message says so.
An address inside an answer is never called.

## Setting up Salesforce

The package signs in with the [client credentials flow](https://help.salesforce.com/s/articleView?id=xcloud.remoteaccess_oauth_client_credentials_flow) of an external client app.
Each step is read in Salesforce's help pages and was not tried.

1. Choose the user the app runs as.
   For more than a trial, make one with the licence "Salesforce Integration" and the profile "Minimum Access - API Only Integrations", and give it a permission set of the licence "Salesforce API Integration" with Read on the objects and fields Studio may show ([integration user](https://help.salesforce.com/s/articleView?id=platform.integration_user)).
2. In Setup, App Manager, choose New External Client App, with the Distribution State "Local" ([page](https://help.salesforce.com/s/articleView?id=xcloud.create_a_local_external_client_app)).
3. In its API settings, tick Enable OAuth, enter any https address of your own as the callback URL, which is asked for and not used, choose the scope "Manage user data via APIs (api)" and no other, and tick Enable Client Credentials Flow.
   Without that scope Salesforce gives a token and answers no request with it ([article](https://help.salesforce.com/s/articleView?id=005226515&type=1)).
4. In the app's Policies, tick Enable Client Credentials Flow once more and enter the user of step 1 under Run As ([page](https://help.salesforce.com/s/articleView?id=xcloud.configure_client_credentials_flow_for_external_client_apps)).
5. In the app's Settings, OAuth Settings, open Consumer Key and Secret.
6. In Setup, My Domain, copy the current My Domain URL.

API access comes with the Enterprise, Unlimited, Performance and Developer Edition.

**Everybody who uses the connection in Studio sees what the Run As user may see**, whatever their own rights in Salesforce are.
So the rights of that user are the guard, and Read on what is needed is enough.

## What it costs

Each request is one of the [API calls](https://developer.salesforce.com/docs/platform/salesforce-app-limits-cheatsheet/guide/salesforce-app-limits-platform-api.html) that the whole org, its integrations too, shares in 24 hours: 15,000 in a Developer Edition, and 100,000 and 1,000 more for each licence in an Enterprise Edition.
This is what an act in Studio costs, by the documentation:

| Act | API calls |
|---|---|
| Opening a connection, and the check every minute | 0 |
| Test Connection | 1 |
| The tree with its numbers | 1 |
| Columns for completion, once for each session | at most 8 |
| Opening an object's columns or source | 0 or 1 |
| A click on an object, or the first page of a query, up to 2,000 rows | 1 |
| Load More | 0 while the rows are held, else 1 for up to 2,000 rows |
| The monitoring panel | 0, or 1 before anything else was sent |

- Studio keeps the tree and the editor in sessions of their own, so each asks for its own token.
- A session is not a connection: Studio 2.8.0 closes one after 30 minutes without use, and the next one reads the list and the columns again, up to 9 calls.
- The columns for completion are read ahead for at most 75 standard objects, 100 custom ones and 25 settings, first for those Salesforce keeps a list of last used records of.
  25 of them are asked for in one [composite](https://developer.salesforce.com/docs/platform/api-rest/guide/resources-composite-composite-post.html), which is documented as one call.
  The package compares the org's own count before and after each: where it rose by as much as the composite has parts, no more are sent on that connection, and the first opening has cost about 26 calls.
  Another client's calls in the same moment can look like that, and then too no more are sent.
- Past 90% of the org's calls no columns are read ahead.
  A query of your own is never held back.
- From 80% on, Test Connection says so, and each result says how many calls are used.
- A page is a call of its own: with Studio's pages of 500, 2,000 rows were 4 calls on the scripted server.
- A page that needs more than one answer of Salesforce's takes a call for each, and the result says how many it took.
  Salesforce sends at most 2,000 rows in one, by the documentation, and may send fewer than were asked for.
  On the scripted server the first page of 5,000 rows was 3 calls and Load More then 2, and each page of 500 was 5 where the server sent 100 rows at a time.
  One run stops after 25.

## What it supports

- The tree: the objects the Run As user may query, in the folders Standard Objects, Custom Objects, Settings and Metadata Types, and History, Sharing and Feeds.
  Platform events and what Salesforce marks as hidden are left out.
  An object the user may not see is not in Salesforce's list, so a missing one is a right that is missing.
- An object's fields with their types, its Id as the key, and a foreign key where a reference leads to one object alone.
  Indexes beside the one of the Id are not answered by the API.
- The source: Salesforce's description of the object as JSON, cut to its labels, its fields with their help texts, formulas and picklist values, the names a child query uses, and its record types.
- The editor: one SOQL query, below.
- Cancel, health, and a panel with the org's API calls.

Agent mode and MCP are closed.
There is no SOSL, no deleted record, no write, no row edit and no transaction.

**What is held.**
The list of objects and the descriptions stay in the session, at most 600 of them.
After 15 minutes the list is asked for again with its date, and stays with the descriptions where Salesforce says that nothing changed.
A description that was read later stands for 15 minutes from its own reading.
So a new field shows after up to 15 minutes, or on a new connection.

## The editor

A query is one [`SELECT`](https://developer.salesforce.com/docs/platform/salesforce-soql-sosl/guide/sforce-api-calls-soql-select.html): fields, fields of a parent (`Owner.Name`), child queries, `TYPEOF`, `FIELDS()`, aliases, functions, and every clause that reads.
One `;` at the end is taken off before it is sent.

These are refused on every connection, before anything is sent, because they change something:

| Clause | What it changes |
|---|---|
| `FOR VIEW`, `FOR REFERENCE` | [When a record was last viewed](https://developer.salesforce.com/docs/platform/salesforce-soql-sosl/guide/sforce-api-calls-soql-select-for-view-for-reference.html), and the user's list of recent records |
| `FOR UPDATE` | It locks the records |
| `UPDATE TRACKING`, `UPDATE VIEWSTAT` | [The statistics of articles](https://developer.salesforce.com/docs/platform/salesforce-soql-sosl/guide/sforce-api-calls-soql-select-update-tracking-update-viewstat.html) |

Refused as well are `ALL ROWS`, a comment, a `*`, a second query, a function that is not on the package's list of SOQL's 27, and a sign outside a text that SOQL does not use.
A field or an alias called `for` or `update` passes only behind a dot, as in `Owner.For`.
A statement may have 100,000 characters, and 12,000 as it stands in the address of its request.

A click on an object runs `SELECT FIELDS(ALL) FROM Account LIMIT 50`.
"Generate Query" writes the fields by name, at most 100, without addresses, locations and files.

A field the user may not see is not in the answer of `FIELDS(ALL)`, and named in a query it is an error, not a null.

### Pages

Salesforce sends 200 to 2,000 records at once, and more or fewer than were asked for.
What came beyond the page is held for the next one, for the last 4 results and 8 MiB of them.
Of each result one place is held, so where two pages of it are read at the same time, only the one that ends last can be continued.
A page that is no longer held is refused, and the statement has to be run again: without `ORDER BY` a second run may order its rows otherwise.
The package adds no `LIMIT` and no `OFFSET`.
Salesforce keeps the rest of a result for [two days](https://developer.salesforce.com/docs/platform/salesforce-app-limits-cheatsheet/guide/salesforce-app-limits-platform-soslsoql.html).

### Cancel

The API has no way to end a query.
Cancel ends the request at once, and the query may run on in Salesforce until it ends or times out, after two minutes; its API call is counted.

## What the values mean

| Value | Cell |
|---|---|
| text, true and false | as sent |
| number | a number, or its digits as a text where a number would lose some |
| date, time, date with a time | the text sent, in UTC |
| Id | the 18 characters sent |
| multi-select picklist | the text with its `;` |
| file | the address of its content as a text; it is not fetched |
| parent | a column for each of its fields, such as `Owner.Name` |
| address, location | a document |
| child query | a list of its records, and so is one inside of it |

A parent that is null has null in each field that was asked for.
Where not all records of a child query came, the result says in how many rows; query the child object itself to read them.
A result has no types of its columns, since the answer states none.
`SELECT COUNT() FROM Account` is one row with the column `COUNT()`.

## Limits

- One answer may hold 32 MiB and 3,000,000 values, one description 8 MiB, and all answers of one run 64 MiB.
- A result may have 5,000 columns and the tree 20,000 objects.
- A request may take 130 seconds for a query and 60 for a description, or less where the connection's Query Timeout says so.
- Four requests run at once on a connection.
- Nothing is sent again by itself, but once after Salesforce ended the session of a token: then a new one is asked for.

## Checking it

`bun run live:salesforce` checks the package under Bun and under Node.js on its own scripted server, which needs nothing and says nothing about Salesforce.
With `SALESFORCE_LIVE_HOST`, `SALESFORCE_LIVE_KEY` and `SALESFORCE_LIVE_SECRET` set it then asks Salesforce itself, after a question, with about 50 API calls that read alone.
It prints no host, key, token, id or value of a record.

Not measured, and first to be asked there: whether a composite of 25 descriptions counts as one call; whether the setup above is all an ordinary org needs; the form of an error's message; whether `FIELDS(ALL)` reads every kind of object; and whether a query runs on after its request ended.

## Security notes

- The key, the secret and every token are kept out of every message, also where a server repeats them.
- An error of Salesforce's repeats a piece of the query, with the names and addresses in it.
  The package takes the query out before it shows the rest, with its texts and with a word or a number without quotes that stands where a value does.
  A text is taken out as a whole, whether in capitals or small letters.
  What can remain is a part of it, such as `Jane` of `'Jane Doe'`, a text of one or two letters without its quotes, and a word in another place of the query, such as a field's name.
  Studio's log holds the message that is shown.
- The check every minute asks which versions the address serves, without signing in.
  It proves nothing about the key.
- A token is not revoked when a connection closes; its session ends as the org's session settings say.
