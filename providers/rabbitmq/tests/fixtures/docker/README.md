# RabbitMQ fixture

The RabbitMQ services of the package's compose file, the files they mount, and the files the package's live checks and CI step read.
The provider, its fixture and its tests are described in [`docs/rabbitmq.md`](../../../docs/rabbitmq.md).

| File | Mounted by | What it does |
|---|---|---|
| `compose.yml` | nothing: it is the file that mounts the others | The RabbitMQ brokers and their one-shots, run from the repository's root as the commands below show |
| `enabled_plugins` | every broker and the CI step's broker, read-only | Enables `rabbitmq_management`, `rabbitmq_prometheus` and `rabbitmq_stream_management`; the image alone enables the first two, and Test Connection's queue check needs the third |
| `cluster.conf` | `rabbitmq-cluster-1` to `-3` | Classic peer discovery of the three nodes by name |
| `loopback.conf` | the broker `tests/live/rabbitmq-captures.ts` records, as its header shows | Admits `studio-browse` from the broker's own host alone, for the capture of that refusal |
| `tls.conf` | `rabbitmq-tls` | AMQP over TLS on 5671 and the management API over TLS on 15671 |
| `certs.sh` | `rabbitmq-tls-certs` | Writes a CA and a server certificate into the `rabbitmq-tls-certs` volume when missing, so no key is committed |

No password is written in the compose file: every RabbitMQ service reads `RABBITMQ_LIVE_ADMIN_PASSWORD` and `RABBITMQ_LIVE_FIXTURE_PASSWORD` from the shell, with no default, and a broker refuses to start without the first.
The seed (`tests/live/rabbitmq-seed.ts` of this package) builds both at run time; export them once per shell, then start and seed the default fixture, from the repository's root:

```bash
eval "$(bun providers/rabbitmq/tests/live/rabbitmq-seed.ts --env)"
docker compose -p libredb-studio -f providers/rabbitmq/tests/fixtures/docker/compose.yml up -d rabbitmq rabbitmq-init
```

While they are not exported, every command on the compose file, for any service, warns that the two variables are not set.

The seed refuses a broker that is already seeded, because a stream publish appends and would move every offset the captures key on.
To seed again, remove both containers by name and start them again:

```bash
docker rm -f libredb-rabbitmq libredb-rabbitmq-init
docker compose -p libredb-studio -f providers/rabbitmq/tests/fixtures/docker/compose.yml up -d rabbitmq rabbitmq-init
```

The cluster and TLS profiles are started by service name, because a profile with no names also starts every default service of the file:

```bash
docker compose -p libredb-studio -f providers/rabbitmq/tests/fixtures/docker/compose.yml --profile rabbitmq-cluster up -d --wait rabbitmq-cluster-1 rabbitmq-cluster-2 rabbitmq-cluster-3
docker compose -p libredb-studio -f providers/rabbitmq/tests/fixtures/docker/compose.yml --profile rabbitmq-tls up -d --wait rabbitmq-tls-certs rabbitmq-tls
```

The administrator is `libredb-admin` and the four Studio users (`studio-reader`, `studio-browse`, `studio-wide-read`, `studio-untagged`) share one fixture password; both are the values `bun providers/rabbitmq/tests/live/rabbitmq-seed.ts --env` exports, built at run time and never written in the repository.
