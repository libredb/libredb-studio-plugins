# @libredb/provider-msaccess

## 0.1.7

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.1.6

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.1.5

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.1.4

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.1.3

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.1.2

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.1.1

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.1.0

### Minor Changes

- f45be31: A new provider for Microsoft Access.
  It reads `.accdb` and `.mdb` files of Access 97 to 2019 that are on the Studio server, with their database password where they have one, and never writes to a file.
  The tree shows the tables with their columns and relationships and the linked tables by name, and the editor takes a JSON request that reads or counts a table with conditions.
  Each request reads the file in a process of its own with a time and a memory limit, so a damaged file ends one read.
  Calculated columns, attachments and columns with several values in one cell are listed and not read in this version, and no SQL is read.
