# @libredb/provider-spanner

This package has not been run against Google Cloud Spanner yet.
What it says about the service was read in Google's documentation; its calls were measured on Google's emulator 1.5.63.
`@libredb/provider-spanner` is the LibreDB Studio provider for Google Cloud Spanner and Google Cloud Spanner (PostgreSQL).
A database of Spanner has one of two dialects, GoogleSQL or PostgreSQL, and each is a connection type of its own.
A write is one transaction: it is committed once, and where the answer to the commit is lost the message says that the write may have been made.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own documents are [docs/spanner.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/spanner/docs/spanner.md) and [docs/spannerpg.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/spanner/docs/spannerpg.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
