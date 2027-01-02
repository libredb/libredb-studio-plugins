# @libredb/provider-dicomweb

## 0.1.0

### Minor Changes

- edee6b2: Add a provider for archives of medical images that speak DICOMweb.
  Studies, series and instances are searched in the standard's own form and read page by page, and the metadata of a study, a series or an instance is read with each element under its word.
  A search is sent only with filters that archives read alike, and an answer with rows that do not fit them is refused.
  It sends reads alone, fetches no image, and signs in with a user and a password, a token, or OAuth2 client credentials.
