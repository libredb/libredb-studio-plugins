# @libredb/provider-opcua

## 0.1.28

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.1.27

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.1.26

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.1.25

### Patch Changes

- Updated dependencies [1ebb710]
- Updated dependencies [d243716]
  - @libredb/provider-sdk@0.22.0

## 0.1.24

### Patch Changes

- Updated dependencies [dd6864b]
- Updated dependencies [e2b494f]
  - @libredb/provider-sdk@0.21.0

## 0.1.23

### Patch Changes

- Updated dependencies [94ee59c]
  - @libredb/provider-sdk@0.20.0

## 0.1.22

### Patch Changes

- Updated dependencies [59c3a99]
- Updated dependencies [e34d64a]
  - @libredb/provider-sdk@0.19.0

## 0.1.21

### Patch Changes

- Updated dependencies [1534873]
  - @libredb/provider-sdk@0.18.0

## 0.1.20

### Patch Changes

- Updated dependencies [e428a40]
- Updated dependencies [5eb24b3]
- Updated dependencies [e428a40]
- Updated dependencies [8dad218]
- Updated dependencies [e428a40]
- Updated dependencies [ec8e095]
  - @libredb/provider-sdk@0.17.0

## 0.1.19

### Patch Changes

- Updated dependencies [fa4428e]
- Updated dependencies [a27c67b]
  - @libredb/provider-sdk@0.16.0

## 0.1.18

### Patch Changes

- Updated dependencies [6edc81e]
  - @libredb/provider-sdk@0.15.1

## 0.1.17

### Patch Changes

- Updated dependencies [00ff214]
- Updated dependencies [00ff214]
  - @libredb/provider-sdk@0.15.0

## 0.1.16

### Patch Changes

- Updated dependencies [a10385b]
- Updated dependencies [68f1e43]
- Updated dependencies [ff26c6f]
- Updated dependencies [875c691]
  - @libredb/provider-sdk@0.14.0

## 0.1.15

### Patch Changes

- 9b0a6d8: The package now bundles node-opcua-client 2.198.5, with node-opcua-certificate-manager 2.198.3, node-opcua-transport 2.198.4 and node-opcua-security-ecc 2.198.4.
  The elliptic-curve security policies, which node-opcua moved into the last of these, still open when `securityPolicyUri` names one.
  A server certificate, or the certificate of a CA above it, that carries a critical extension the library does not process, such as name constraints, is now refused even when it is trusted, as RFC 5280 asks.
  The refusal says that Studio made it, and what to do.
  Any other trust list and client certificate are used as they are.
- aaa7cae: A read request the package refuses, such as broken JSON, an unknown key or an empty text, is answered as `refused-before-send` with the outcome `not-sent`.
  It was answered as a configuration error (code `CONFIG_ERROR`), and an empty text as a query error, whose `outcome` read `unknown`.
  The sentences are the same.
- Updated dependencies [a6f689f]
- Updated dependencies [57ce233]
  - @libredb/provider-sdk@0.13.0

## 0.1.14

### Patch Changes

- Updated dependencies [8412787]
- Updated dependencies [92b7e9f]
- Updated dependencies [94b8c82]
  - @libredb/provider-sdk@0.12.0

## 0.1.13

### Patch Changes

- Updated dependencies [3bd9bb7]
  - @libredb/provider-sdk@0.11.0

## 0.1.12

### Patch Changes

- Updated dependencies [6bd9b56]
  - @libredb/provider-sdk@0.10.1

## 0.1.11

### Patch Changes

- Updated dependencies [f11c965]
- Updated dependencies [70f11a0]
- Updated dependencies [118f133]
- Updated dependencies [2f253ba]
- Updated dependencies [029f99c]
  - @libredb/provider-sdk@0.10.0

## 0.1.10

### Patch Changes

- Updated dependencies [bd15e93]
- Updated dependencies [2ca72df]
- Updated dependencies [5df21f5]
  - @libredb/provider-sdk@0.9.0

## 0.1.9

### Patch Changes

- b15dc01: The notes on the `dns.lookupService` guard name the throw it still catches: an empty host name, which `dns.lookup` answers with a `null` address on Node.js 24 and Bun 1.5.
  A zone-indexed IPv6 address no longer throws on a supported runtime.
- Updated dependencies [b45a874]
- Updated dependencies [ea7d0cf]
- Updated dependencies [f29dc6e]
- Updated dependencies [e4854c7]
- Updated dependencies [fb97692]
  - @libredb/provider-sdk@0.8.0

## 0.1.8

### Patch Changes

- c191d88: The security notes say that Studio refuses a tunnel's far end written as a link-local address, AWS's IPv6 instance metadata address or an IPv6 address with a zone before it opens the tunnel, and that a far end given as a name is not checked.

## 0.1.7

### Patch Changes

- 040e193: The security notes say that Studio also refuses a client certificate or private key path in a providers directory, and that it checks the default state directory but not one `LIBREDB_OPCUA_PKI_ROOT` names.
- 040e193: The security notes say which connections `DB_HTTP_BLOCK_PRIVATE_HOSTS` covers: every connection but an entry of the operator's own seed file read with `SEED_LITERAL_VALUES` off.
  They also say that link-local addresses and AWS's IPv6 instance metadata address are refused for every connection, whether or not the flag is on.
- eb94cea: Link Studio's security controls page at its new path.

## 0.1.6

### Patch Changes

- 56a7637: The package now bundles node-opcua-client and node-opcua-transport 2.196.0, with node-opcua-certificate-manager 2.195.0.
  A server that acknowledges a larger receive buffer than the client offered no longer makes the client accept chunks past the size it asked for.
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

- d58da52: The package now bundles node-opcua-client 2.194.0, with node-opcua-certificate-manager and node-opcua-transport 2.193.0.
  An answer whose sequence header the library does not expect now fails its read at once, naming the broken connection, instead of waiting out the transaction timeout, and the next read is answered on a new channel.

## 0.1.1

### Patch Changes

- 99cda5a: Every package's npm page now links to its source directory and to the repository's issues, and each provider package's page shows a README.
