# @libredb/provider-salesforce

This package has not been run against Salesforce yet.
What it says about Salesforce was read in Salesforce's documentation, and its requests were tried on a server scripted from it.

`@libredb/provider-salesforce` is the LibreDB Studio provider for Salesforce.
It reads the records of an org with SOQL over the REST API, and writes nothing.
Each read is one of the API calls that the whole org shares in 24 hours, 15,000 of them in a Developer Edition.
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

The eight are documented as one call for 25 objects each.
Where the org's own count shows that each object seems to be a call, the package stops after the first 25.
Studio 2.8.0 closes a session after 30 minutes without use, and the next one reads the list and the columns again, up to 9 calls.
A page is a call of its own: with Studio's pages of 500, 2,000 rows were 4 calls on the scripted server.
A page that needs more than one answer costs one for each: the first of 5,000 rows was 3 calls and Load More then 2, and pages of 500 were 5 where the server sent 100 rows at a time.

[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/salesforce.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/salesforce/docs/salesforce.md), which says how to set up the app in Salesforce.
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
