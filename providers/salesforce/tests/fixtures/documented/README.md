# Fixtures

No answer here, and none the tests script, was recorded from Salesforce.
The scripted server (`tests/helpers/fake-salesforce.ts`) and the texts of the tests are written by hand from these pages, read on 2026-12-30.

| What | Page |
|---|---|
| The token and its refusals | <https://help.salesforce.com/s/articleView?id=xcloud.remoteaccess_oauth_client_credentials_flow>, <https://help.salesforce.com/s/articleView?id=sf.remoteaccess_oauth_flow_errors> |
| Versions | <https://developer.salesforce.com/docs/platform/api-rest/guide/dome-versions.html> |
| The list of objects, and a description | <https://developer.salesforce.com/docs/platform/api/guide/sforce-api-calls-describeglobal-describeglobalresult.html>, <https://developer.salesforce.com/docs/platform/api/guide/sforce-api-calls-describesobjects-describesobjectresult.html> |
| A list that did not change | <https://developer.salesforce.com/docs/platform/api-rest/guide/resources-describeglobal.html> |
| A composite | <https://developer.salesforce.com/docs/platform/api-rest/guide/resources-composite-composite-post.html> |
| A query, its batches and its next records | <https://developer.salesforce.com/docs/platform/api-rest/guide/dome-query.html>, <https://developer.salesforce.com/docs/platform/api-rest/guide/headers-queryoptions.html> |
| The count of the org's calls | <https://developer.salesforce.com/docs/platform/api-rest/guide/headers-api-usage.html> |
| Status codes and error codes | <https://developer.salesforce.com/docs/platform/api-rest/guide/errorcodes.html> |

The form of a query's error message, which repeats a piece of the query, a pointer and `ERROR at Row:1:Column:8`, is not on a page of Salesforce's: it follows messages that users published.

- `statements.json` holds the queries that only read, in the forms of the SOQL reference, and the texts that are refused, each with the sentence and the word it is about.
- `errors.json` holds errors written by hand: a code of Salesforce's list with a message in our words or as users published it, and the query it answers where it answers one.
