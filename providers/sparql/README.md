# @libredb/provider-sparql

`@libredb/provider-sparql` is the LibreDB Studio provider for SPARQL.
It has been run against Apache Jena Fuseki 6.4.0, Eclipse RDF4J 6.1.0, Oxigraph 0.5.14, QLever 0.7.0 and Virtuoso Open Source 7.2.17, and through a gateway that asks for a sign-in.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/sparql.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/sparql/docs/sparql.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
