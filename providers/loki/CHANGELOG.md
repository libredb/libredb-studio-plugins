# @libredb/provider-loki

## 0.1.6

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.1.5

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.1.4

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.1.3

### Patch Changes

- 8ce52b9: The connection dialog itself refuses `.` and `..` as a tenant, as the package did when the connection was opened.

## 0.1.2

### Patch Changes

- 04e6e76: "Load more" reaches the last line of a result whose page was cut by its size one line before it.

## 0.1.1

### Patch Changes

- 656b504: A read of all rows at once asks for up to 1,000 lines at a time, about an eighth of the requests it took before.
  Where a request of that size is not answered within 10 seconds, or within three times what the answer before it took, the read goes on with 127 lines at a time.
  The refusal of a tenant names every rule it applies.
  A read whose time is up names the time limit it ran under.

## 0.1.0

### Minor Changes

- 1d4c9ef: Reads the logs of Grafana Loki 3.x: labels and their values in the tree, LogQL with its time range in the first line, every line page by page, metric queries as tables, and the tenant as a field of the connection.
