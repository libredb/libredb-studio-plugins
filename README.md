# libredb-studio-plugins

This repository holds the database providers of [LibreDB Studio](https://github.com/libredb/libredb-studio).
It holds three kinds of package, each published to npm with its own version:

- `sdk/` is the provider SDK, [`@libredb/provider-sdk`](sdk/), which states what a provider package declares and answers.
- `providers/<name>/` is one provider package, which teaches Studio one or more engines.
- `catalog/` is the provider catalog, [`@libredb/provider-catalog`](catalog/), which the release publishes after the providers: every provider version it published, for Studio's provider installer, and the list of everything they connect to.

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

Each provider package with the engines it connects to, and below it the products it reaches through one of them, because they speak that engine's protocol.
`bun run products:write` writes this list from the manifests, and `scripts/tests/repository-files.test.ts` holds it.
[`products.json`](catalog/README.md#productsjson) of the provider catalog states the same with categories and tested versions, for a program to read.

<!-- products:start -->

- [`@libredb/provider-activemq`](providers/activemq/): Apache Artemis, Apache ActiveMQ Classic
- [`@libredb/provider-athena`](providers/athena/): Amazon Athena
- [`@libredb/provider-azurestorage`](providers/azurestorage/): Azure Storage
  - Through Azure Storage: Azurite
- [`@libredb/provider-bigquery`](providers/bigquery/): BigQuery
- [`@libredb/provider-cassandra`](providers/cassandra/): Apache Cassandra
  - Through Apache Cassandra: ScyllaDB
- [`@libredb/provider-chirpstack`](providers/chirpstack/): ChirpStack
- [`@libredb/provider-chromadb`](providers/chromadb/): Chroma
- [`@libredb/provider-clickhouse`](providers/clickhouse/): ClickHouse
- [`@libredb/provider-consul`](providers/consul/): Consul
- [`@libredb/provider-couchbase`](providers/couchbase/): Couchbase
- [`@libredb/provider-couchdb`](providers/couchdb/): Apache CouchDB
- [`@libredb/provider-cratedb`](providers/cratedb/): CrateDB
- [`@libredb/provider-cubrid`](providers/cubrid/): CUBRID
- [`@libredb/provider-d1`](providers/d1/): Cloudflare D1
- [`@libredb/provider-databend`](providers/databend/): Databend
- [`@libredb/provider-databricks`](providers/databricks/): Databricks
- [`@libredb/provider-db2`](providers/db2/): Db2 LUW
- [`@libredb/provider-dgraph`](providers/dgraph/): Dgraph
- [`@libredb/provider-dicomweb`](providers/dicomweb/): DICOMweb archive
  - Through DICOMweb archive: Orthanc, dcm4chee-arc
- [`@libredb/provider-dremio`](providers/dremio/): Dremio
- [`@libredb/provider-druid`](providers/druid/): Apache Druid
- [`@libredb/provider-duckdb`](providers/duckdb/): DuckDB
- [`@libredb/provider-dynamodb`](providers/dynamodb/): Amazon DynamoDB
  - Through Amazon DynamoDB: DynamoDB Local, ScyllaDB Alternator
- [`@libredb/provider-elasticsearch`](providers/elasticsearch/): Elasticsearch, OpenSearch
- [`@libredb/provider-etcd`](providers/etcd/): etcd
- [`@libredb/provider-exasol`](providers/exasol/): Exasol
- [`@libredb/provider-fhir`](providers/fhir/): FHIR server
  - Through FHIR server: HAPI FHIR, Blaze, Medplum
- [`@libredb/provider-firebird`](providers/firebird/): Firebird
- [`@libredb/provider-firestore`](providers/firestore/): Firestore
- [`@libredb/provider-gnmi`](providers/gnmi/): gNMI
- [`@libredb/provider-googlesheets`](providers/googlesheets/): Google Sheets
- [`@libredb/provider-graylog`](providers/graylog/): Graylog
- [`@libredb/provider-greptimedb`](providers/greptimedb/): GreptimeDB
- [`@libredb/provider-harper`](providers/harper/): Harper
- [`@libredb/provider-hbase`](providers/hbase/): Apache HBase
- [`@libredb/provider-hive`](providers/hive/): Apache Hive, Apache Impala
  - Through Apache Hive: Apache Kyuubi
- [`@libredb/provider-iceberg`](providers/iceberg/): Apache Iceberg
  - Through Apache Iceberg: Apache Polaris, Lakekeeper, Project Nessie, Apache Gravitino, Unity Catalog, SeaweedFS Iceberg Catalog
- [`@libredb/provider-ignite`](providers/ignite/): Apache Ignite
  - Through Apache Ignite: GridGain
- [`@libredb/provider-influxdb`](providers/influxdb/): InfluxDB (InfluxQL), InfluxDB 3 (SQL)
- [`@libredb/provider-iotdb`](providers/iotdb/): Apache IoTDB, Apache IoTDB (table model)
- [`@libredb/provider-iris`](providers/iris/): InterSystems IRIS
- [`@libredb/provider-kafka`](providers/kafka/): Apache Kafka
  - Through Apache Kafka: Redpanda, Confluent Platform
- [`@libredb/provider-kubernetes`](providers/kubernetes/): Kubernetes
- [`@libredb/provider-ldap`](providers/ldap/): LDAP
  - Through LDAP: OpenLDAP, 389 Directory Server, Samba AD
- [`@libredb/provider-libredb`](providers/libredb/): LibreDB
- [`@libredb/provider-libsql`](providers/libsql/): libSQL
- [`@libredb/provider-loki`](providers/loki/): Grafana Loki
- [`@libredb/provider-manticore`](providers/manticore/): Manticore Search
- [`@libredb/provider-meilisearch`](providers/meilisearch/): Meilisearch
- [`@libredb/provider-milvus`](providers/milvus/): Milvus
- [`@libredb/provider-modbus`](providers/modbus/): Modbus
- [`@libredb/provider-mongodb`](providers/mongodb/): MongoDB
  - Through MongoDB: FerretDB, Percona Server for MongoDB
- [`@libredb/provider-mqtt`](providers/mqtt/): MQTT
  - Through MQTT: Eclipse Mosquitto, EMQX, HiveMQ CE, NanoMQ
- [`@libredb/provider-msaccess`](providers/msaccess/): Microsoft Access
- [`@libredb/provider-mssql`](providers/mssql/): SQL Server
- [`@libredb/provider-mtconnect`](providers/mtconnect/): MTConnect
- [`@libredb/provider-mysql`](providers/mysql/): MySQL
  - Through MySQL: MariaDB, Percona Server for MySQL, TiDB, StarRocks, Apache Doris, Vitess, OceanBase, SingleStore, Dolt, GreatSQL
- [`@libredb/provider-nats`](providers/nats/): NATS
- [`@libredb/provider-neo4j`](providers/neo4j/): Neo4j
- [`@libredb/provider-netconf`](providers/netconf/): NETCONF
- [`@libredb/provider-opcua`](providers/opcua/): OPC UA
- [`@libredb/provider-oracle`](providers/oracle/): Oracle
- [`@libredb/provider-oxia`](providers/oxia/): Oxia
- [`@libredb/provider-postgres`](providers/postgres/): PostgreSQL
  - Through PostgreSQL: Citus, CockroachDB, Materialize, RisingWave, OrioleDB, TimescaleDB, YugabyteDB, Apache Cloudberry (incubating), Greenplum, AlloyDB Omni, ParadeDB, Percona Distribution for PostgreSQL, Neon, Supabase, PostGIS, pgvector, Apache AGE
- [`@libredb/provider-prometheus`](providers/prometheus/): Prometheus
  - Through Prometheus: VictoriaMetrics, Thanos, Grafana Mimir, Cortex
- [`@libredb/provider-pulsar`](providers/pulsar/): Apache Pulsar
- [`@libredb/provider-qdrant`](providers/qdrant/): Qdrant
- [`@libredb/provider-questdb`](providers/questdb/): QuestDB
- [`@libredb/provider-rabbitmq`](providers/rabbitmq/): RabbitMQ
- [`@libredb/provider-redis`](providers/redis/): Redis
  - Through Redis: Valkey, DragonflyDB, KeyDB, Garnet, FalkorDB, Redict, Kvrocks
- [`@libredb/provider-redshift`](providers/redshift/): Amazon Redshift
- [`@libredb/provider-rqlite`](providers/rqlite/): rqlite
- [`@libredb/provider-s3`](providers/s3/): S3-compatible object storage
  - Through S3-compatible object storage: MinIO, Garage, RustFS, Ceph, SeaweedFS
- [`@libredb/provider-salesforce`](providers/salesforce/): Salesforce
- [`@libredb/provider-saphana`](providers/saphana/): SAP HANA
- [`@libredb/provider-snmp`](providers/snmp/): SNMP
- [`@libredb/provider-snowflake`](providers/snowflake/): Snowflake
- [`@libredb/provider-solr`](providers/solr/): Apache Solr
- [`@libredb/provider-spanner`](providers/spanner/): Google Cloud Spanner, Google Cloud Spanner (PostgreSQL)
- [`@libredb/provider-spark`](providers/spark/): Apache Spark
- [`@libredb/provider-sparkplug`](providers/sparkplug/): Sparkplug B
- [`@libredb/provider-sparql`](providers/sparql/): SPARQL
  - Through SPARQL: Apache Jena Fuseki, Eclipse RDF4J, Oxigraph, Virtuoso Open Source, QLever
- [`@libredb/provider-sqlite`](providers/sqlite/): SQLite
- [`@libredb/provider-surrealdb`](providers/surrealdb/): SurrealDB
- [`@libredb/provider-tdengine`](providers/tdengine/): TDengine
- [`@libredb/provider-thethingsstack`](providers/thethingsstack/): The Things Stack
- [`@libredb/provider-timeplus`](providers/timeplus/): Timeplus Proton
- [`@libredb/provider-trino`](providers/trino/): Trino, Presto
- [`@libredb/provider-typesense`](providers/typesense/): Typesense
- [`@libredb/provider-victorialogs`](providers/victorialogs/): VictoriaLogs
- [`@libredb/provider-weaviate`](providers/weaviate/): Weaviate
- [`@libredb/provider-zookeeper`](providers/zookeeper/): Apache ZooKeeper

<!-- products:end -->

## Licence

The repository is released under the MIT licence, in [LICENSE](LICENSE).
