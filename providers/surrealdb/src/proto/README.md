# SurrealDB wire definitions

The package's gRPC client speaks SurrealDB's protocol as the `.proto` files in this directory define it.
Nothing here is edited by hand: the vendored files are upstream's bytes, and `descriptor.ts` is generated from them.

## Provenance

The files come from `surrealdb/surrealdb-protocol` at the tag `v0.15.0`, commit `d6aba866653c4d271a10fe0df49aaabe3b82bd75`.
Each file was fetched from `https://raw.githubusercontent.com/surrealdb/surrealdb-protocol/v0.15.0/<upstream path>`.
The package's `tests/unit/descriptor.test.ts` holds every vendored file to the digest recorded here.

| Vendored file | Upstream path | SHA-256 |
|---|---|---|
| `LICENSE` | `LICENSE` | `2165441a9b0e6246a670d9e6219b3f47acd6443afe55a5931288795ecfeb4629` |
| `surrealdb/protocol/rpc/v1/common.proto` | `surrealdb/protocol/rpc/v1/common.proto` | `b16190eb1c923dc2479780327b370a02ac9a4eaace0a3b3165bfbacc16c5edfb` |
| `surrealdb/protocol/rpc/v1/rpc.proto` | `surrealdb/protocol/rpc/v1/rpc.proto` | `4d5a0221692d711f641dc8e62f6a865b058c46a6aeb13fafaa99d5aecd397169` |
| `surrealdb/protocol/v1/error.proto` | `surrealdb/protocol/v1/error.proto` | `b16bceed17981979ce493cc1d861a1023e3b7c3915874472975d6bce8a54028b` |
| `surrealdb/protocol/v1/value.proto` | `surrealdb/protocol/v1/value.proto` | `f235e9c33a38af23c196fcb1ab92c78d15d053e63e372c7c0a0aed651268cc39` |

`LICENSE` is the repository's copy of the Apache License 2.0, and the repository has no NOTICE file at that tag.

## What the descriptor holds

The two calls GetCapabilities and Query, and the messages they reach.
The generator leaves out every other call of the service, so the client cannot encode one, whatever a caller asks of it.

## Regenerating the descriptor

Run `node scripts/generate-surrealdb-descriptor.mjs` from the package's directory after any change in this directory, and commit the result.
To move to another release, replace the files, update the tag, the commit and the digests above, and regenerate; that is a provider change, measured again like any other.
