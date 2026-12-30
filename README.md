# libredb-studio-plugins

This repository holds the database providers of [LibreDB Studio](https://github.com/libredb/libredb-studio).
It holds three kinds of package, each published to npm with its own version:

- `sdk/` is the provider SDK, [`@libredb/provider-sdk`](sdk/), which states what a provider package declares and answers.
- `providers/<name>/` is one provider package, which teaches Studio one or more engines.
- `catalog/` is the provider catalog, [`@libredb/provider-catalog`](catalog/), which the release publishes after the providers and names every provider version it published, for Studio's provider installer.

The SDK's [guide](sdk/README.md) is where a provider author starts, and its [contract](sdk/CONTRACT.md) holds the rules.

## How Studio uses these packages

Studio takes the packages from npm, never from this repository.
It pins the SDK in its [package.json](https://github.com/libredb/libredb-studio/blob/main/package.json) and the providers it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json), each at one exact version.
A change made here reaches Studio users once it is released here and Studio bumps the pin.

## Working on a package

You need Bun 1.5.0 and Node.js 24.

```bash
bun install --frozen-lockfile
bun scripts/run-tests.ts providers/postgres   # the tests of one package
bun scripts/run-tests.ts sdk                  # the SDK's tests
(cd providers/postgres && node build.mjs --outdir "$PWD/../../dist/postgres")   # build one package; --outdir is absolute
bun run gate                                  # what CI runs on a pull request
```

`bun run test` runs every test file, each in its own process.
`bun run gate` runs the Bun version check, the formatter check, the linter, the type check, knip, every test with coverage, the 90% line coverage floor of each package and every package's build.
[CONTRIBUTING.md](CONTRIBUTING.md) describes how a change is proposed and released.

## Packages

The provider packages, as `scripts/tests/repository-files.test.ts` holds this list:

- [`@libredb/provider-athena`](providers/athena/)
- [`@libredb/provider-bigquery`](providers/bigquery/)
- [`@libredb/provider-cassandra`](providers/cassandra/)
- [`@libredb/provider-chirpstack`](providers/chirpstack/)
- [`@libredb/provider-chromadb`](providers/chromadb/)
- [`@libredb/provider-clickhouse`](providers/clickhouse/)
- [`@libredb/provider-consul`](providers/consul/)
- [`@libredb/provider-couchbase`](providers/couchbase/)
- [`@libredb/provider-couchdb`](providers/couchdb/)
- [`@libredb/provider-d1`](providers/d1/)
- [`@libredb/provider-databend`](providers/databend/)
- [`@libredb/provider-databricks`](providers/databricks/)
- [`@libredb/provider-db2`](providers/db2/)
- [`@libredb/provider-dremio`](providers/dremio/)
- [`@libredb/provider-druid`](providers/druid/)
- [`@libredb/provider-duckdb`](providers/duckdb/)
- [`@libredb/provider-dynamodb`](providers/dynamodb/)
- [`@libredb/provider-elasticsearch`](providers/elasticsearch/)
- [`@libredb/provider-etcd`](providers/etcd/)
- [`@libredb/provider-exasol`](providers/exasol/)
- [`@libredb/provider-firebird`](providers/firebird/)
- [`@libredb/provider-firestore`](providers/firestore/)
- [`@libredb/provider-gnmi`](providers/gnmi/)
- [`@libredb/provider-googlesheets`](providers/googlesheets/)
- [`@libredb/provider-greptimedb`](providers/greptimedb/)
- [`@libredb/provider-harper`](providers/harper/)
- [`@libredb/provider-hbase`](providers/hbase/)
- [`@libredb/provider-hive`](providers/hive/)
- [`@libredb/provider-ignite`](providers/ignite/)
- [`@libredb/provider-influxdb`](providers/influxdb/)
- [`@libredb/provider-iotdb`](providers/iotdb/)
- [`@libredb/provider-iris`](providers/iris/)
- [`@libredb/provider-kafka`](providers/kafka/)
- [`@libredb/provider-kubernetes`](providers/kubernetes/)
- [`@libredb/provider-libredb`](providers/libredb/)
- [`@libredb/provider-libsql`](providers/libsql/)
- [`@libredb/provider-manticore`](providers/manticore/)
- [`@libredb/provider-meilisearch`](providers/meilisearch/)
- [`@libredb/provider-milvus`](providers/milvus/)
- [`@libredb/provider-modbus`](providers/modbus/)
- [`@libredb/provider-mongodb`](providers/mongodb/)
- [`@libredb/provider-mqtt`](providers/mqtt/)
- [`@libredb/provider-msaccess`](providers/msaccess/)
- [`@libredb/provider-mssql`](providers/mssql/)
- [`@libredb/provider-mtconnect`](providers/mtconnect/)
- [`@libredb/provider-mysql`](providers/mysql/)
- [`@libredb/provider-nats`](providers/nats/)
- [`@libredb/provider-neo4j`](providers/neo4j/)
- [`@libredb/provider-netconf`](providers/netconf/)
- [`@libredb/provider-opcua`](providers/opcua/)
- [`@libredb/provider-oracle`](providers/oracle/)
- [`@libredb/provider-oxia`](providers/oxia/)
- [`@libredb/provider-postgres`](providers/postgres/)
- [`@libredb/provider-prometheus`](providers/prometheus/)
- [`@libredb/provider-pulsar`](providers/pulsar/)
- [`@libredb/provider-qdrant`](providers/qdrant/)
- [`@libredb/provider-questdb`](providers/questdb/)
- [`@libredb/provider-rabbitmq`](providers/rabbitmq/)
- [`@libredb/provider-redis`](providers/redis/)
- [`@libredb/provider-redshift`](providers/redshift/)
- [`@libredb/provider-rqlite`](providers/rqlite/)
- [`@libredb/provider-s3`](providers/s3/)
- [`@libredb/provider-salesforce`](providers/salesforce/)
- [`@libredb/provider-saphana`](providers/saphana/)
- [`@libredb/provider-snmp`](providers/snmp/)
- [`@libredb/provider-snowflake`](providers/snowflake/)
- [`@libredb/provider-solr`](providers/solr/)
- [`@libredb/provider-spanner`](providers/spanner/)
- [`@libredb/provider-spark`](providers/spark/)
- [`@libredb/provider-sparkplug`](providers/sparkplug/)
- [`@libredb/provider-sqlite`](providers/sqlite/)
- [`@libredb/provider-surrealdb`](providers/surrealdb/)
- [`@libredb/provider-tdengine`](providers/tdengine/)
- [`@libredb/provider-thethingsstack`](providers/thethingsstack/)
- [`@libredb/provider-timeplus`](providers/timeplus/)
- [`@libredb/provider-trino`](providers/trino/)
- [`@libredb/provider-weaviate`](providers/weaviate/)
- [`@libredb/provider-zookeeper`](providers/zookeeper/)

## Licence

The repository is released under the MIT licence, in [LICENSE](LICENSE).
