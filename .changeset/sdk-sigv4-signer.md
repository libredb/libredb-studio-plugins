---
"@libredb/provider-sdk": minor
---

`sigV4Signer` in `@libredb/provider-sdk/net` signs the requests of the text transport with AWS Signature Version 4.

- A package gives it the keys, an optional session token (`SigV4Credentials`), the region, the service's name and a clock, and passes it to `createTextTransport` as `signer`.
- It signs Host, Content-Type and every `x-amz-*` header with the request's text, and reads no key from an environment variable, a file or a metadata address.
