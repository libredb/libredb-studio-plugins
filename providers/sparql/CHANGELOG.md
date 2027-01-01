# @libredb/provider-sparql

## 0.1.0

### Minor Changes

- a9bed28: Queries graph databases over the SPARQL protocol, measured with Apache Jena Fuseki, Eclipse RDF4J, Oxigraph, QLever and Virtuoso Open Source: SELECT, ASK, CONSTRUCT and DESCRIBE read page by page, and graphs with their classes and properties in the tree.
  No update is sent, and a read-only connection also refuses SERVICE and functions outside of the standards.
