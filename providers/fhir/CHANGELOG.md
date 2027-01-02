# @libredb/provider-fhir

## 0.1.1

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.1.0

### Minor Changes

- 866b3ea: Add a provider for servers that speak HL7 FHIR.
  A search in the standard's own form is checked by the server's description before it is sent and read page by page, and a single record, its history and each of its versions can be read.
  The tree lists the kinds of record with their filters, and no record is asked for before a person asks for one.
  It sends reads alone, and signs in with a user and a password, a token, or OAuth2 client credentials.

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2
