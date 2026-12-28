# gNMI wire definitions

The package's gRPC client speaks gNMI as the `.proto` files in this directory define it.
Nothing here is edited by hand: the vendored files are upstream's bytes, and `descriptor.ts` is generated from them.

## Provenance

The files come from `openconfig/gnmi` at the tag `v0.14.1`, commit `8b7dd494c4f6ff517431965d662621d8884bad0f`, whose `gnmi.proto` declares `gnmi_service` 0.10.0.
Each file was fetched with `gh api -H "Accept: application/vnd.github.raw" "repos/openconfig/gnmi/contents/<upstream path>?ref=v0.14.1"`.
The package's `tests/unit/descriptor.test.ts` holds every vendored file to the digest recorded here.

| Vendored file | Upstream path | SHA-256 |
|---|---|---|
| `LICENSE` | `LICENSE` | `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30` |
| `gnmi/gnmi.proto` | `proto/gnmi/gnmi.proto` | `45abf90bfee289544e2430c8ce1b5b10e4f851736a508ddba54d3cf12e82f7b7` |
| `gnmi_ext/gnmi_ext.proto` | `proto/gnmi_ext/gnmi_ext.proto` | `b0e96bd0c540cf249512783ee5abeb3f0d05805115f18c7d714ac90316981e2e` |

Both `.proto` files carry the Apache License 2.0 header, `LICENSE` is the repository's copy of that licence, and the repository has no NOTICE file at that tag.

## What the descriptor holds

The three calls Capabilities, Get and Subscribe, and the messages they reach.
The generator leaves out the Set call with its messages, the subscription mode POLL with the poll message, and every extension but Depth.
So the client cannot encode a write, whatever a caller asks of it.
The mode STREAM stays, because it is the enum's zero, which an unset mode means on the wire; `src/grpc-client.ts` sets ONCE in the one place that builds a subscription.

## Regenerating the descriptor

Run `node scripts/generate-gnmi-descriptor.mjs` from the package's directory after any change in this directory, and commit the result.
To move to another release, replace the files, update the tag, the commit and the digests above, and regenerate; that is a provider change, measured again like any other.
