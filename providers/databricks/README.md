# @libredb/provider-databricks

This package has not been run against Databricks yet.
What it says about Databricks was read in Databricks' documentation, and its requests were tried on a server scripted from it.
`@libredb/provider-databricks` is the LibreDB Studio provider for Databricks.
It runs SQL on a SQL warehouse and shows the catalogs of Unity Catalog.
A statement starts the warehouse where it is stopped, a click on a table in Studio's tree included, and the warehouse is billed until it stops by itself.
Opening a connection, Test Connection, the tree and the panels send no statement.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/databricks.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/databricks/docs/databricks.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
