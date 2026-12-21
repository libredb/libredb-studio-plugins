# @libredb/provider-s3

## 0.1.7

### Patch Changes

- eb94cea: Link Studio's security controls page at its new path.

## 0.1.6

### Patch Changes

- Updated dependencies [6173858]
  - @libredb/provider-sdk@0.7.0

## 0.1.5

### Patch Changes

- Updated dependencies [d250d16]
  - @libredb/provider-sdk@0.6.0

## 0.1.4

### Patch Changes

- Updated dependencies [fe05957]
  - @libredb/provider-sdk@0.5.0

## 0.1.3

### Patch Changes

- 7657666: The bundle carries the code of `@libredb/provider-sdk` 0.4.0, with no change in behaviour.

## 0.1.2

### Patch Changes

- d58da52: The Parquet preview now bundles hyparquet 1.35.1 and hyparquet-compressors 1.1.5.
  A delta-encoded UINT32 column whose first value is above 2,147,483,647 now previews its real values, where 3,000,000,000 used to show as 852,516,352.
  An LZ4 page whose last sequence carries no literals now decompresses.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
