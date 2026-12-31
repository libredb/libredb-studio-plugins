# @libredb/provider-googlesheets

This package has not been run against Google Sheets yet.
What it says about Google Sheets was read in Google's documentation, and its requests were tried on a server scripted from it.
`@libredb/provider-googlesheets` is the LibreDB Studio provider for Google Sheets.
It reads one spreadsheet as tables, signed in with the key of a service account the spreadsheet is shared with as Viewer, and never writes to it.
Google gives a service account 60 reads a minute, which all connections with the same key share.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/googlesheets.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/googlesheets/docs/googlesheets.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
