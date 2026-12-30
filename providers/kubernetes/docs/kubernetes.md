# Kubernetes

The `kubernetes` engine connects LibreDB Studio to a Kubernetes API server, read-only.
`@libredb/provider-kubernetes` serves it over HTTPS through the SDK's text transport; the editor runs a read-only subset of `kubectl`.

## Connection

The fields are `host` (labelled API server), `port`, `password` (labelled Token), `database` (Default namespace), `namespaces`, `apiPath` and `tlsServerName`; the port defaults to 6443.
A user name is refused: basic authentication is not taken (`connection.refused` in the manifest).
The checks below are in `src/connection-options.ts` and `src/tls.ts`, and none of their refusals quotes the value it refuses.

- The token is a bearer token without the word `Bearer`, visible ASCII only.
  With no token the connection signs in with a client certificate under SSL / TLS, whose certificate and key must come as a pair, or goes out anonymous.
- `database` is the default namespace, `default` when empty, and must be a DNS-1123 label.
- `namespaces` lists the namespaces the tree shows, separated by commas or spaces: DNS-1123 labels, no repeat, at most 1,000, and the default namespace must be among them.
  When it is set, no namespace list is read from the cluster.
- `apiPath` is a path every request goes under, such as `/k8s/clusters/<id>` behind Rancher.
  It must start with `/`, may not hold `%`, `?`, `#`, an empty, `.` or `..` segment, and may not hold the segments `api`, `apis`, `proxy`, `namespaces`, `nodes`, `services`, `pods`, `openapi` or `version`.
- `tlsServerName` is the name the certificate is checked against when it differs from the host; otherwise it is the host or, through an SSH tunnel, the tunnel's far end, never the local forward.

The TLS modes are `disable`, `require`, `verify-system`, `verify-ca` and `verify-full`.
`disable` sends plain HTTP, accepted only to this machine (for `kubectl proxy`) and only when the operator sets `KUBERNETES_ALLOW_LOOPBACK_PLAINTEXT`.
`require`, or a verifying mode whose check a stored `rejectUnauthorized: false` turns off, is refused unless the operator sets `KUBERNETES_ALLOW_INSECURE_TLS`, since it would send the token to a server whose certificate is not checked.
Both switches are declared in the manifest's `runtime.env` and read only through the open's declared environment (`src/env-switches.ts`).

A pasted kubeconfig of at most 1 MiB fills one connection entry per context through the package's importer (`src/kubeconfig-import.ts`).
It reads the text as data: aliases, merge keys, `%YAML` and `%TAG` directives and non-standard tags are refused, and a credential plugin (`exec`, `auth-provider`), a file path, a proxy, an impersonation or a basic-auth pair is not imported and is named in the context's notice.

## What it supports

The editor runs exactly one read-only `kubectl` command per run (`src/commands.ts`, `src/parse.ts`):
`get`, `describe`, `logs`, `top pod`, `top node`, `events`, `api-resources`, `api-versions`, `explain`, `auth can-i`, `auth whoami` and `version`, each with the flags the manifest's `writtenIn` sentence lists.
`get` reads one resource type per statement and takes `-o wide`, `name`, `json` or `yaml`; `get -w` returns what arrives within a bounded window; `logs` reads the latest lines and never follows.
A list is read in pages of 500, and a statement answers at most 5,000 rows.
Its rows hold at most 32 MiB together, and one response at most 16 MiB, 4,194,304 values, and 1,000,000 lists and objects among them; past those a page is read again with 250 objects where its objects are read, and past that the statement says to narrow the list.
A running command can be cancelled.

The tree has one container level, the namespace, and groups its kinds under Workloads, Config, Network, Storage and Access Control, beside events, nodes, namespaces, custom resource definitions and custom resources; each object has a YAML Source.
Monitoring offers the overview; the agent reading is health.

## What it refuses

The package is read-only whatever the connection's mode says (`policy.writeReach` is `none`).
The parser refuses before anything is sent every command that writes, runs code or opens a tunnel (`create`, `apply`, `edit`, `patch`, `delete`, `scale`, `exec`, `attach`, `cp`, `port-forward`, `proxy`, `debug` and the rest), read-only commands outside v1 (`config`, `cluster-info`, `wait`, `diff` and others), every connection flag (`--kubeconfig`, `--context`, `--server`, `--token` and the like), every flag outside a command's column, and any shell syntax.

Under the parser, every request is admitted on its final method, path and query before any socket opens (`src/request-policy.ts`):
`GET` on discovery and health (`/api`, `/apis`, `/version`, `/readyz`, the OpenAPI v3 documents), on a collection only when discovery lists `list` for it (`watch` for a watch), on an object only with `get`, and on `pods/{name}/log`; and `POST` only to the three self reviews, with a body Studio builds.
Every other method, path and subresource is refused, and `exec`, `attach`, `portforward`, `proxy`, `token`, `eviction` and `binding` by name.
Object and namespace names are checked before a path is built, and nothing is percent-encoded into a path.

## Agent mode and MCP

The manifest grants agent execution and MCP statement reads, with the agent credential given as a token whose RBAC bounds what the agent reads.
The agent's reader admits what the console's parser admits, without Studio's paging line, and a statement of at most 4096 characters (`src/request-reader.ts`).
Every agent answer is the machine projection (`src/machine-read.ts`, `src/machine-redaction.ts`): values are masked and keys kept for env values, probe and hook headers, container commands and args, every annotation value and the data of every ConfigMap and Secret, and every Secret's name is masked wherever it is referenced.
Log lines, event messages, status and condition messages, label values and custom-resource fields with no rule are not masked.
`inspect_schema` lists relations only, which no Kubernetes kind is, so it names no object.
A result past the row or byte budget is refused rather than cut.

## Measured against a live server

No live test in this package measures a server.
The recorded answers under `tests/fixtures/kubernetes/` were captured from k3s clusters by a Studio script since deleted, and are frozen until they are recorded again; each set's `manifest.json` names its image:
`mirror.gcr.io/rancher/k3s:v1.35.5-k3s1` (`v1.35.5`), `mirror.gcr.io/rancher/k3s:v1.30.14-k3s2` (`v1.30.14`) and `mirror.gcr.io/rancher/k3s:v1.29.15-k3s1` (`v1.29.15`).
The package's integration test, `tests/integration/kubernetes-provider.test.ts`, replays them; the cluster kit is under `tests/fixtures/docker/kubernetes/`.
The manifest's `compatibility` names those three versions.

## Security

Read-only rests on the request allowlist, not on the identity: a Kubernetes identity often holds more than reading, such as `get` on `nodes/proxy`, which reaches every node's kubelet.
The connection dialog recommends a ServiceAccount token bound to the built-in `view` role or to `studio-reader`, which `tests/fixtures/docker/kubernetes/studio-reader.yaml` defines as `view` plus `get` and `list` on the cluster-scoped kinds `view` leaves out, never Secrets.
In the editor, every answer to a request for core Secrets, and every object whose kind is `Secret` wherever it arrives, loses its `data`, `stringData` and `kubectl.kubernetes.io/last-applied-configuration` annotation before any surface reads it, and any other annotation value of a Secret that is not short plain text is replaced by a marker (`src/redaction.ts`).
Every object loses `managedFields`.
Every socket dials through the egress service Studio hands each call, so Studio's rule on which addresses may be dialled applies, and a session without the service dials nothing (`src/egress.ts`).
Studio's egress rule is described in https://github.com/libredb/libredb-studio/blob/main/docs/SECURITY_CONTROLS.md.
