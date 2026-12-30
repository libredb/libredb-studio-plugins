# @libredb/provider-timeplus

## 0.1.0

### Minor Changes

- 8e3f1c1: The first version of the Timeplus Proton provider.
  It runs every statement of Proton over its HTTP interface, ends a read that waits for new rows after ten seconds with the rows that came, and shows databases, streams, views, dictionaries and functions as the object tree.
