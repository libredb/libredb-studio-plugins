# @libredb/provider-cubrid

## 0.1.2

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.1.1

### Patch Changes

- 764c85d: Studio no longer takes the text encoding of a connection for a secret, so a message of the server that holds its name is shown.

## 0.1.0

### Minor Changes

- f014f5c: The first version of the CUBRID provider, over the broker's own protocol and without a driver.
  
  It runs statements and transactions, reads results as they are asked for, shows the plan of a statement without running it, and offers the tree of owners with their tables, views, procedures, functions, serials, synonyms and triggers.
  The overview, the active sessions and the sizes of tables are shown to a member of DBA.
  It was measured with CUBRID 11.2.9 and 11.4.7.
