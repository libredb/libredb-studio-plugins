# @libredb/provider-firebird

## 0.2.24

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.2.23

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.2.22

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.2.21

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.2.20

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.2.19

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.2.18

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.2.17

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.2.16

### Patch Changes

- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.2.15

### Patch Changes

- cb97866: Firebird's document says how the rows and the BLOBs of a large result are read.
  LibreDB's document gives the size of a file that fits for the heap Studio's container image takes now, half of the container's memory limit.
- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0

## 0.2.14

### Patch Changes

- 6edc81e: The package now bundles node-firebird 2.28.0, which carries its own fix for a runtime without the chacha20 cipher, so Studio's patch of the driver is gone.
  Under Bun a server that requires encryption and offers only ChaCha still refuses the attach as a connection failure, whose words now say that the plugin needs the chacha20 cipher, which the runtime's crypto module does not provide, and name the plugins the server offered.
- Updated dependencies [6edc81e]
  - @libredb/provider-sdk@0.15.1

## 0.2.13

### Patch Changes

- 9f09bfa: The BLOBs of a result are read row by row as the page asks for the rows, so a page of rows with large BLOBs takes the memory of the rows it answers; before, the BLOBs of every row of the page were read first.
  Every row of a result of more than 65,535 rows is answered where all of them are asked for; before, such a result ended early, one of 100,001 rows after 34,465.
- Updated dependencies [00ff214]
- Updated dependencies [00ff214]
  - @libredb/provider-sdk@0.15.0

## 0.2.12

### Patch Changes

- Updated dependencies [a10385b]
- Updated dependencies [68f1e43]
- Updated dependencies [ff26c6f]
- Updated dependencies [875c691]
  - @libredb/provider-sdk@0.14.0

## 0.2.11

### Patch Changes

- Updated dependencies [a6f689f]
- Updated dependencies [57ce233]
  - @libredb/provider-sdk@0.13.0

## 0.2.10

### Patch Changes

- Updated dependencies [8412787]
- Updated dependencies [92b7e9f]
- Updated dependencies [94b8c82]
  - @libredb/provider-sdk@0.12.0

## 0.2.9

### Patch Changes

- Updated dependencies [3bd9bb7]
  - @libredb/provider-sdk@0.11.0

## 0.2.8

### Patch Changes

- Updated dependencies [6bd9b56]
  - @libredb/provider-sdk@0.10.1

## 0.2.7

### Patch Changes

- Updated dependencies [f11c965]
- Updated dependencies [70f11a0]
- Updated dependencies [118f133]
- Updated dependencies [2f253ba]
- Updated dependencies [029f99c]
  - @libredb/provider-sdk@0.10.0

## 0.2.6

### Patch Changes

- Updated dependencies [bd15e93]
- Updated dependencies [2ca72df]
- Updated dependencies [5df21f5]
  - @libredb/provider-sdk@0.9.0

## 0.2.5

### Patch Changes

- Updated dependencies [b45a874]
- Updated dependencies [ea7d0cf]
- Updated dependencies [f29dc6e]
- Updated dependencies [e4854c7]
- Updated dependencies [fb97692]
  - @libredb/provider-sdk@0.8.0

## 0.2.4

### Patch Changes

- Updated dependencies [6173858]
  - @libredb/provider-sdk@0.7.0

## 0.2.3

### Patch Changes

- Updated dependencies [d250d16]
  - @libredb/provider-sdk@0.6.0

## 0.2.2

### Patch Changes

- Updated dependencies [fe05957]
  - @libredb/provider-sdk@0.5.0

## 0.2.1

### Patch Changes

- 7657666: The bundle carries the code of `@libredb/provider-sdk` 0.4.0, with no change in behaviour.

## 0.2.0

### Minor Changes

- 507ddc9: The package now bundles node-firebird 2.27.0, which meets a server's wire encryption with ChaCha64 where the server offers it, with Studio's patch for Bun, whose node:crypto has no chacha20 cipher: under Bun the driver meets the server with Arc4, and a server that requires encryption and offers only ChaCha refuses the attach as a connection failure whose words name that cause.
  A DECFLOAT column is now read as its decimal text, its special values as `NaN`, `Infinity` and `-Infinity`, where the statement used to be refused.
  A value bound to a `TIMESTAMP WITH TIME ZONE` or `TIME WITH TIME ZONE` parameter is now sent, where it used to be refused.
  A zoneless time or timestamp is now answered as the text the server stored, with all four fractional digits, and a wall time in a daylight saving gap of the zone Studio's server runs in as stored.
  Closing a session whose attachment the server ended now completes.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
