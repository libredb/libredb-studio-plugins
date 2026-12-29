# @libredb/provider-athena

This package has not been run against Amazon Athena yet.
What it says about Athena was read in AWS's documentation; its requests were tried on MiniStack 1.6.5, a stand-in for the API.
`@libredb/provider-athena` is the LibreDB Studio provider for Amazon Athena.
Athena bills each statement by what it scans unless the workgroup has reserved capacity, a click on a table in Studio's tree included.
It writes the result of every statement to S3, or to storage of its own where the workgroup says so, the result of a read on a read-only connection too.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/athena.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/athena/docs/athena.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
