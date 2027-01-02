# @libredb/provider-dgraph

## 0.1.0

### Minor Changes

- e4ebb10: Add a provider for Dgraph.
  Queries in DQL run as they are written, and each node is a row, read page by page as the answer comes.
  The types, predicates and edges of a store are in the object tree, and two panels show the figures of the server and the sizes of its predicates.
  A result says when Dgraph cut an ordered block at 1,000 nodes, and which names of the query it does not know for the user.
  It sends reads alone, and signs in with a user of a namespace, a token, or nothing.
