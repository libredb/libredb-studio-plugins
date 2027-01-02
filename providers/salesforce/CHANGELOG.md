# @libredb/provider-salesforce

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

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.1.2

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.1.1

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.1.0

### Minor Changes

- 4e05e9c: A new provider for Salesforce.
  It reads the records of an org with SOQL over the REST API, signs in with the client credentials of an external client app, and shows the org's objects with their fields.
  It writes nothing: a clause such as `FOR VIEW`, which marks records as viewed, is refused before it is sent.
  What Studio reads counts among the org's API calls, so what each act costs is documented, rows beyond a page are held for the next one, and columns are read ahead for a bounded number of objects.
  The secret goes to the org's own My Domain alone, and an error is shown without the query it repeats.
  It has not been run against Salesforce yet; its document says what was read and what was tried.
