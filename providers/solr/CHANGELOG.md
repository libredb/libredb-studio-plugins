# @libredb/provider-solr

## 0.1.4

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.1.3

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.1.2

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.1.1

### Patch Changes

- 37f509e: A source document is shown without indentation where indenting it would take more than 1,000,000 characters.
- e428a40: The JSON of a source document is written by the SDK's `indentedJson`, and its text is unchanged.
- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.1.0

### Minor Changes

- 31eadca: A new provider for Apache Solr, as a standalone server and as a SolrCloud.
  It lists collections, aliases and cores with their fields, runs searches of Solr's JSON Request API, reads a result page by page as rows are asked for, and shows facets as a table.
  It adds and deletes documents after a confirmation, and refuses every write on a read-only connection before it is sent.
  It has been run against Solr 9.11.0 and 10.1.0.

### Patch Changes

- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0
