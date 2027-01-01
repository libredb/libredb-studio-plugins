/**
 * Unit tests for version()-based transactional DDL classification (`src/transactional-ddl.ts`) and refinement
 * composition (`src/provider.ts` `refinementOf`).
 *
 * Fixtures are split explicitly into four groups:
 * 1. Externally sourced real native, compatible and hosted PostgreSQL `version()` outputs.
 * 2. Externally sourced real unrecognised or incompatible PostgreSQL-wire `version()` outputs.
 * 3. Existing repository fixtures and partial issue quotes (not presented as complete external measurements).
 * 4. Synthetic boundary, malformed, and spoofed-prefix cases.
 */
import { describe, expect, test } from "bun:test";
import {
  checkRefinement,
  type Refinement,
  sessionCalls,
  transactionalDdlNotGuaranteed,
} from "@libredb/provider-sdk/calls";
import { composeCalls } from "@libredb/provider-sdk/compose";
import type { Calls } from "@libredb/provider-sdk/manifest";
import manifest from "../../libredb-provider.json" with { type: "json" };
import { refinementOf } from "../../src/provider";
import { classifyTransactionalDdl } from "../../src/transactional-ddl";

import { COMPATIBLE_VERSIONS, PARTIAL_VERSIONS } from "../fixtures/compatible-versions";

const DECLARED_CALLS = composeCalls(manifest.calls as Calls);

interface VersionFixture {
  readonly server: string;
  readonly version: string;
  readonly source: string;
}

const REAL_NATIVE_POSTGRES: readonly VersionFixture[] = [
  {
    server: "PostgreSQL 18.3 (Debian PGDG)",
    version:
      "PostgreSQL 18.3 (Debian 18.3-1.pgdg12+1) on x86_64-pc-linux-gnu, compiled by gcc (Debian 12.2.0-14+deb12u1) 12.2.0, 64-bit",
    source: "https://github.com/go-gitea/gitea/issues/38339",
  },
  {
    server: "PostgreSQL 11.11 (Debian PGDG)",
    version:
      "PostgreSQL 11.11 (Debian 11.11-1.pgdg+1) on x86_64-pc-linux-gnu, compiled by gcc (Debian 10.2.1-6) 10.2.1 20210110, 64-bit",
    source: "https://github.com/thingsboard/thingsboard/issues/5239",
  },
  {
    server: "PostgreSQL 13.16 (Debian clang)",
    version: "PostgreSQL 13.16 on x86_64-pc-linux-gnu, compiled by Debian clang version 12.0.1, 64-bit",
    source: "https://github.com/PostgREST/postgrest/discussions/3774",
  },
  {
    server: "PostgreSQL 16.15 (Ubuntu)",
    version:
      "PostgreSQL 16.15 (Ubuntu 16.15-0ubuntu0.24.04.1) on x86_64-pc-linux-gnu, compiled by gcc (Ubuntu 13.3.0-6ubuntu2~24.04.1) 13.3.0, 64-bit",
    source: "https://rscomputers-ks.com/install-postgresql-ubuntu-26-04-24-04/",
  },
  {
    server: "PostgreSQL 18.4 (Linux gcc)",
    version: "PostgreSQL 18.4 on x86_64-pc-linux-gnu, compiled by gcc (Ubuntu 13.3.0-6ubuntu2) 13.3.0, 64-bit",
    source: "https://www.dash0.com/faq/how-to-check-postgresql-version",
  },
  {
    server: "PostgreSQL 17.2 (Linux gcc)",
    version: "PostgreSQL 17.2 on x86_64-pc-linux-gnu, compiled by gcc 13.2.0, 64-bit",
    source: "https://www.dash0.com/faq/how-to-check-postgresql-version",
  },
  {
    server: "PostgreSQL 13.2 (Alpine musl)",
    version: "PostgreSQL 13.2 on x86_64-pc-linux-musl, compiled by gcc (Alpine 10.2.1_pre1) 10.2.1 20201203, 64-bit",
    source: "https://forums.docker.com/t/upgrade-postgres-9-6-alpine-data-to-13-2-alpine/105803",
  },
  {
    server: "PostgreSQL 16.6 (macOS x86_64)",
    version:
      "PostgreSQL 16.6 on x86_64-apple-darwin23.6.0, compiled by Apple clang version 16.0.0 (clang-1600.0.26.4), 64-bit",
    source: "https://www.tigerdata.com/learn/how-to-install-postgresql-on-macos",
  },
  {
    server: "PostgreSQL 16.6 (macOS Postgres.app)",
    version:
      "PostgreSQL 16.6 (Postgres.app) on aarch64-apple-darwin21.6.0, compiled by Apple clang version 14.0.0 (clang-1400.0.29.102), 64-bit",
    source: "https://www.tigerdata.com/learn/how-to-install-postgresql-on-macos",
  },
  {
    server: "PostgreSQL 16.6 (macOS Homebrew)",
    version:
      "PostgreSQL 16.6 (Homebrew) on x86_64-apple-darwin23.6.0, compiled by Apple clang version 16.0.0 (clang-1600.0.26.4), 64-bit",
    source: "https://www.tigerdata.com/learn/how-to-install-postgresql-on-macos",
  },
  {
    server: "PostgreSQL 13.0 (macOS arm)",
    version:
      "PostgreSQL 13.0 on arm-apple-darwin20.1.0, compiled by Apple clang version 12.0.0 (clang-1200.0.32.28), 64-bit",
    source: "https://www.crunchydata.com/blog/postgresql-benchmarks-apple-arm-m1-macbook-pro-2020",
  },
  {
    server: "PostgreSQL 16.1 (Windows Visual C++)",
    version: "PostgreSQL 16.1, compiled by Visual C++ build 1937, 64-bit",
    source: "https://neon.com/postgresql/administration/version",
  },
  {
    server: "PostgreSQL 18beta1 (Alpine, measured: ROLLBACK undoes its DDL)",
    version: "PostgreSQL 18beta1 on x86_64-pc-linux-musl, compiled by gcc (Alpine 14.2.0) 14.2.0, 64-bit",
    source: "SELECT version() on the postgres:18beta1-alpine image",
  },
  {
    server: "PostgreSQL 9.6.24 (Debian PGDG, the tag after the target, measured: ROLLBACK undoes its DDL)",
    version:
      "PostgreSQL 9.6.24 on x86_64-pc-linux-gnu (Debian 9.6.24-1.pgdg90+1), compiled by gcc (Debian 6.3.0-18+deb9u1) 6.3.0 20170516, 64-bit",
    source: "SELECT version() on the postgres:9.6 image",
  },
  {
    server: "Citus on PostgreSQL 15.7",
    version: "PostgreSQL 15.7 on x86_64-pc-linux-gnu, compiled by gcc (GCC) 4.8.5 20150623 (Red Hat 4.8.5-44), 64-bit",
    source: "https://github.com/citusdata/citus/issues/7633",
  },
];

const REAL_HOSTED_POSTGRES: readonly VersionFixture[] = [
  {
    server: "Amazon Aurora PostgreSQL 13.3",
    version: "PostgreSQL 13.3 on x86_64-pc-linux-gnu, compiled by x86_64-pc-linux-gnu-gcc (GCC) 7.4.0, 64-bit",
    source: "https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/AuroraPostgreSQL.Updates.html",
  },
  {
    server: "Amazon RDS for PostgreSQL 14.12",
    version: "PostgreSQL 14.12 on x86_64-pc-linux-gnu, compiled by gcc (GCC) 7.3.1 20180712 (Red Hat 7.3.1-12), 64-bit",
    source:
      "https://aws.amazon.com/blogs/database/use-pgactive-for-rolling-major-version-upgrades-in-amazon-rds-for-postgresql/",
  },
  {
    server: "Amazon RDS for PostgreSQL 16.3",
    version: "PostgreSQL 16.3 on x86_64-pc-linux-gnu, compiled by gcc (GCC) 7.3.1 20180712 (Red Hat 7.3.1-12), 64-bit",
    source:
      "https://aws.amazon.com/blogs/database/use-pgactive-for-rolling-major-version-upgrades-in-amazon-rds-for-postgresql/",
  },
  {
    server: "Amazon RDS for PostgreSQL 17.1",
    version: "PostgreSQL 17.1 on x86_64-pc-linux-gnu, compiled by gcc (GCC) 12.4.0, 64-bit",
    source: "https://repost.aws/questions/QU7ldCf1ouT5W653hlAlhbqg/is-there-a-plan-to-support-aws-dms-postgresql-v17",
  },
  {
    server: "Azure Database for PostgreSQL Flexible Server 16.9",
    version: "PostgreSQL 16.9 on x86_64-pc-linux-gnu, compiled by gcc (GCC) 11.2.0, 64-bit",
    source:
      "https://learn.microsoft.com/en-us/answers/questions/4372773/inconsistent-behavior-on-azure-postgres-flexible-s",
  },
  {
    server: "Google Cloud SQL for PostgreSQL 14.5",
    version: "PostgreSQL 14.5 on x86_64-pc-linux-gnu, compiled by Debian clang version 12.0.1, 64-bit",
    source: "https://discuss.google.dev/t/cloudsql-postgresql-in-reboot-try-to-recover-loop/109536",
  },
  {
    server: "Neon PostgreSQL 18.7",
    version:
      "PostgreSQL 18.7 (a21afb5) on aarch64-unknown-linux-gnu, compiled by gcc (Ubuntu 13.3.0-6ubuntu2~24.04.1) 13.3.0, 64-bit",
    source: "https://neon.com/docs/changelog/2026-11-13",
  },
  {
    server: "Supabase PostgreSQL 15.8",
    version: "PostgreSQL 15.8 on x86_64-pc-linux-gnu, compiled by gcc (GCC) 13.2.0, 64-bit",
    source: "https://github.com/supabase/supabase/issues/36091",
  },
  {
    server: "Supabase PostgreSQL 17.6",
    version: "PostgreSQL 17.6 on aarch64-unknown-linux-gnu, compiled by gcc (GCC) 15.2.0, 64-bit",
    source: "https://github.com/supabase/supabase/issues/46821",
  },
];

const REAL_NOT_GUARANTEED: readonly VersionFixture[] = [
  {
    server: "CockroachDB CCL v21.2.5",
    version: "CockroachDB CCL v21.2.5 (x86_64-apple-darwin19, built 2022/02/07 21:04:05, go1.16.6)",
    source: "https://docs.cockroachlabs.com/docs/cockroachcloud/ccloud-reference",
  },
  {
    server: "CockroachDB CCL v2.0.0",
    version: "CockroachDB CCL v2.0.0 (x86_64-unknown-linux-gnu, built 2018/04/03 20:56:09, go1.10)",
    source: "https://github.com/cockroachdb/cockroach/issues/24546",
  },
  {
    server: "CockroachDB CCL v2.1.3",
    version: "CockroachDB CCL v2.1.3 (x86_64-unknown-linux-gnu, built 2018/12/17 19:15:31, go1.10.3)",
    source: "https://github.com/cockroachdb/cockroach/issues/33729",
  },
  {
    server: "YugabyteDB 2025.1.4.0 (PG 15.12)",
    version:
      "PostgreSQL 15.12-YB-2025.1.4.0-b0 on aarch64-unknown-linux-gnu, compiled by clang version 19.1.0 (https://github.com/yugabyte/llvm-project.git a2a6b655e14e7fa1fcf1011a6cb29cb8575249c0), 64-bit",
    source: "https://github.com/yugabyte/yugabyte-db/issues/5154",
  },
  {
    server: "YugabyteDB 2025.2.6.0 (PG 15.12)",
    version:
      "PostgreSQL 15.12-YB-2025.2.6.0-b0 on aarch64-unknown-linux-gnu, compiled by clang version 19.1.0 (https://github.com/yugabyte/llvm-project.git a2a6b655e14e7fa1fcf1011a6cb29cb8575249c0), 64-bit",
    source: "https://github.com/yugabyte/yugabyte-db/issues/5154",
  },
  {
    server: "YugabyteDB 2026.1.1.1 (PG 15.12)",
    version:
      "PostgreSQL 15.12-YB-2026.1.1.1-b0 on aarch64-unknown-linux-gnu, compiled by clang version 21.1.1 (https://github.com/yugabyte/llvm-project.git efca861cc42178cc4c555d605b36c79d7d121cc1), 64-bit",
    source: "https://github.com/yugabyte/yugabyte-db/issues/5154",
  },
  {
    server: "RisingWave 3.1.0",
    version: "PostgreSQL 13.14.0-RisingWave-3.1.0",
    source: "https://github.com/risingwavelabs/risingwave/issues/27928",
  },
  {
    server: "RisingWave 3.1.1",
    version: "PostgreSQL 13.14.0-RisingWave-3.1.1",
    source: "https://github.com/risingwavelabs/risingwave/issues/27991",
  },
];

const REAL_COMPATIBLE_BUILDS: readonly VersionFixture[] = [
  ...COMPATIBLE_VERSIONS,
  {
    server: "Cloudberry Database 1.5.2",
    version:
      "PostgreSQL 14.4 (Cloudberry Database 1.5.2+4859142 build dev) on x86_64-pc-linux-gnu, compiled by gcc (GCC) 9.5.0, 64-bit",
    source: "https://github.com/apache/cloudberry/discussions/909",
  },
  {
    server: "Apache Cloudberry 2.0.0-incubating",
    version:
      "PostgreSQL 14.4 (Apache Cloudberry 2.0.0-incubating build 1) on x86_64-pc-linux-gnu, compiled by gcc (GCC) 13.3.1 20250418 (RED SOFT 13.3.1-3), 64-bit",
    source: "https://github.com/apache/cloudberry/discussions/1371",
  },
  {
    server: "Greenplum Database 6.8.1",
    version:
      "PostgreSQL 9.4.24 (Greenplum Database 6.8.1 build dev) on x86_64-unknown-linux-gnu, compiled by gcc (GCC) 8.5.0 20210514 (Red Hat 8.5.0-28), 64-bit",
    source: "https://github.com/apache/cloudberry/discussions/1371",
  },
  {
    server: "Percona Server for PostgreSQL 17.9.1",
    version:
      "PostgreSQL 17.9 - Percona Server for PostgreSQL 17.9.1 - Percona Distribution on x86_64-pc-linux-gnu, compiled by gcc (Ubuntu 13.3.0-6ubuntu2~24.04.1) 13.3.0, 64-bit",
    source: "https://forums.percona.com/t/upgrade-from-17-9-to-18-3-1-seems-stuck/40625",
  },
  {
    server: "Percona Server for PostgreSQL 18.4.2",
    version:
      "PostgreSQL 18.4 - Percona Server for PostgreSQL 18.4.2 on x86_64-pc-linux-gnu, compiled by gcc (GCC) 14.2.1 20250110 (Red Hat 14.2.1-13), 64-bit",
    source: "https://github.com/percona/percona-postgresql-operator/pull/1675",
  },
];

const REPOSITORY_AND_PARTIAL_FIXTURES: readonly VersionFixture[] = [
  {
    server: "PostgreSQL 16.2 (existing repo Windows fixture)",
    version: "PostgreSQL 16.2, compiled by Visual C++ build 1941, 64-bit",
    source: "providers/postgres/tests/integration/postgres-provider.test.ts",
  },
  {
    server: "CockroachDB CCL v26.4.1 (existing repo fixture)",
    version: "CockroachDB CCL v26.4.1 (x86_64-pc-linux-gnu)",
    source: "providers/postgres/tests/integration/postgres-provider.test.ts",
  },
  {
    server: "YugabyteDB 2026.1.2.0 (existing repo fixture)",
    version: "PostgreSQL 11.2-YB-2026.1.2.0-b0",
    source: "providers/postgres/tests/integration/postgres-provider.test.ts",
  },
  {
    server: "YugabyteDB 2026.1.3.3 (partial prefix quoted in #3870 review)",
    version: "PostgreSQL 15.12-YB-2026.1.3.3-b0 on ...",
    source: "https://github.com/libredb/libredb-studio/issues/3870#issuecomment-8077796945",
  },
  {
    server: "YugabyteDB 2024.2.11.0 (partial version)",
    version: "PostgreSQL 11.2-YB-2024.2.11.0-b0",
    source: "https://github.com/yugabyte/yugabyte-db/issues/5154#issuecomment-5696694961",
  },
];

describe("classifyTransactionalDdl", () => {
  test.each(REAL_NATIVE_POSTGRES)(
    "omits transactionalDdl for real native PostgreSQL fixture: $server ($source)",
    ({ version }) => {
      expect(classifyTransactionalDdl(version)).toBeUndefined();
    },
  );

  test.each(REAL_HOSTED_POSTGRES)(
    "omits transactionalDdl for real hosted PostgreSQL fixture: $server ($source)",
    ({ version }) => {
      expect(classifyTransactionalDdl(version)).toBeUndefined();
    },
  );

  test.each(REAL_COMPATIBLE_BUILDS)("omits transactionalDdl for compatible build: $server ($source)", ({ version }) => {
    expect(classifyTransactionalDdl(version)).toBeUndefined();
  });

  test.each(PARTIAL_VERSIONS)("omits transactionalDdl for partial fixture: $server ($source)", ({ version }) => {
    expect(classifyTransactionalDdl(version)).toBeUndefined();
  });

  test("accepts synthetic variants with no repeated release, no builder or another builder", () => {
    const [oriole, greenplum] = PARTIAL_VERSIONS;
    expect(classifyTransactionalDdl(oriole.version.replace(" 18.6 on", " on"))).toBeUndefined();
    expect(classifyTransactionalDdl(greenplum.version.replace(" Bhuvnesh C.", ""))).toBeUndefined();
    expect(classifyTransactionalDdl(greenplum.version.replace("Bhuvnesh C.", "Alice B."))).toBeUndefined();
  });

  test("rejects malformed product metadata and misplaced suffixes", () => {
    const unix = " on linux, compiled by gcc, 64-bit";
    const oriole = "PostgreSQL 18.6 OrioleDB beta 19 PGTAG=patches18_2";
    const greenplum = "PostgreSQL 12.12 (Greenplum Database 7.1.0 build ";
    const commit = "commit:" + "a".repeat(40);
    const compiled = " compiled on Dec 30 2026 08:37:37";
    const dev = greenplum + "dev)" + unix + compiled;
    for (const version of [
      "PostgreSQL 16.16 - Percona Distributions" + unix,
      "PostgreSQL 16.16 - Unknown - Percona Distribution" + unix,
      "PostgreSQL 16.16 on percona-linux, compiled by gcc, 64-bit",
      oriole.replace("patches18_2", "...") + unix,
      oriole + " alpine: build:bad 18.6" + unix,
      oriole + " build:bad 18.6" + unix,
      oriole + " 18.6 build:2026-12-30T21:06:19+00:00" + unix,
      PARTIAL_VERSIONS[0].version.replace(" 18.6 on", " 18.5 on"),
      greenplum + "commit:)" + unix,
      greenplum + commit.slice(0, -1) + ")" + unix,
      greenplum + commit.slice(0, -1) + "z)" + unix,
      greenplum + "dev Open Source)" + unix,
      greenplum + commit + ") Open Source" + unix,
      "PostgreSQL 14.4 (Apache Cloudberry 2.1.0 build " + commit + " Open Source)" + unix,
      "PostgreSQL 14.4 (Cloudberry Database 2.1.0 build dev)" + unix + compiled + " Alice B.",
      dev + " arbitrary text",
      dev + " Alice B",
      dev + " Alice B. extra",
      dev + " Alice B.; SELECT 1",
      dev + " Alice B.\u0000",
      dev + " Alice B.\r",
      dev + " Alice B.\n",
      dev + " Alice\tB.",
      dev.replace("gcc", "gcc (yUgAbYtE)") + " Alice B.",
    ]) {
      expect(classifyTransactionalDdl(version), version).toBe("not-guaranteed");
    }
  });

  test.each(REAL_NOT_GUARANTEED)(
    "returns not-guaranteed for real unrecognised or incompatible fixture: $server ($source)",
    ({ version }) => {
      expect(classifyTransactionalDdl(version)).toBe("not-guaranteed");
    },
  );

  test("handles existing repository fixtures and partial YugabyteDB versions", () => {
    const [pgWin, crdb, ybRepo, ...partialVersions] = REPOSITORY_AND_PARTIAL_FIXTURES;
    expect(classifyTransactionalDdl(pgWin.version)).toBeUndefined();
    expect(classifyTransactionalDdl(crdb.version)).toBe("not-guaranteed");
    expect(classifyTransactionalDdl(ybRepo.version)).toBe("not-guaranteed");
    for (const { version } of partialVersions) {
      expect(classifyTransactionalDdl(version)).toBe("not-guaranteed");
    }
  });

  test("returns not-guaranteed for synthetic missing, empty, malformed, unknown, and spoofed-prefix cases", () => {
    const syntheticNotGuaranteed: readonly (string | undefined)[] = [
      undefined,
      "",
      "   \t  ",
      "PostgreSQL 18.4",
      "PostgreSQL",
      "PostgreSQL 18.4 on x86_64-pc-linux-gnu",
      "PostgreSQL 18.4 on x86_64-pc-linux-gnu, compiled by  , 64-bit",
      "postgresql 18.4 on x86_64-pc-linux-gnu, compiled by gcc 13.2.0, 64-bit",
      "PostgreSQL 18.4 (UnknownFork 1.0) on x86_64-pc-linux-gnu, compiled by gcc 13.2.0, 64-bit",
      "PostgreSQL 18.4 (Debian 18.4-1.pgdg13+1) on x86_64-pc-linux-gnu, compiled by clang (https://github.com/yugabyte/llvm-project.git 0123456), 64-bit",
      "PostgreSQL 18.4 on x86_64-pc-linux-gnu, compiled by gcc (CockroachDB) 13.2.0, 64-bit",
      "PostgreSQL 18.4 on x86_64-pc-linux-gnu, compiled by gcc 13.2.0, 64-bit\nCockroachDB CCL v26.4.1",
      "PostgreSQL 18.4 on x86_64-pc-linux-gnu, compiled by gcc 13.2.0, 64-bit\u0000",
      "PostgreSQL 18.4 on x86_64-pc-linux-gnu, compiled by gcc 13.2.0, 64-bit; extra",
      "PostgreSQL 15.12-yb-2026.1.3.3-b0 on x86_64-pc-linux-gnu, compiled by clang 19.1.0, 64-bit",
      "Materialize v26.44.1",
      "PostgreSQL 9.5-Materialize",
      "UnknownSQL 1.0",
      "PostgreSQL 17.12 - Percona Server for PostgreSQLish 17.12.1 on linux, compiled by gcc, 64-bit",
      "PostgreSQL 18.6 OrioleDB beta 19 PGTAG= on linux, compiled by gcc, 64-bit",
      "PostgreSQL 18.6 OrioleDB beta 19 PGTAG=patches18 on linux, compiled by RisingWave, 64-bit",
      "PostgreSQL 12.12 (Greenplum DatabaseX 7.1.0 build dev) on linux, compiled by gcc, 64-bit",
      "PostgreSQL 14.4 (Apache Cloudberry 2.1.0 build dev) on linux, compiled by gcc, 64-bit compiled on unknown",
      "PostgreSQL 15.20 (RaspbianX 15.20-0+deb12u1) on linux, compiled by gcc, 32-bit",
      "PostgreSQL 15.20 on linux, compiled by Greenplum, 64-bit",
      "PostgreSQL 17.1 on x86_64-pc-linux-gnu, compiled by gcc (GCC) 12.4.0, 64-bit\n",
      "PostgreSQL 17.1 on x86_64-pc-linux-gnu, compiled by vendor_yugabyte clang, 64-bit",
      "PostgreSQL 17.1 on x86_64-pc-linux-gnu, compiled by vendor_cockroachdb gcc, 64-bit",
    ];
    for (const value of syntheticNotGuaranteed) {
      expect(classifyTransactionalDdl(value)).toBe("not-guaranteed");
    }
    expect(classifyTransactionalDdl(123 as unknown as string | undefined)).toBe("not-guaranteed");
  });

  test("accepts each form of a release before its first stable one, and only as PostgreSQL writes it", () => {
    const build = " on x86_64-pc-linux-gnu, compiled by gcc (GCC) 14.2.1, 64-bit";
    for (const release of ["19devel", "19beta2", "19rc1"]) {
      expect(classifyTransactionalDdl("PostgreSQL " + release + build), release).toBeUndefined();
    }
    expect(
      classifyTransactionalDdl("PostgreSQL 19beta1 (Debian 19~beta1-1.pgdg13+1)" + build),
      "a beta of the PGDG packages",
    ).toBeUndefined();
    for (const release of ["19", "19beta", "19alpha1", "19.1beta1", "19beta1-YB-2026.1.0.0-b0"]) {
      expect(classifyTransactionalDdl("PostgreSQL " + release + build), release).toBe("not-guaranteed");
    }
  });

  test("accepts a distribution's tag after the target, and no other text there", () => {
    const withTag = (tag: string) => "PostgreSQL 9.6.24 on x86_64-pc-linux-gnu (" + tag + "), compiled by gcc, 64-bit";
    expect(classifyTransactionalDdl(withTag("Ubuntu 9.6.24-1.pgdg18.04+1"))).toBeUndefined();
    for (const tag of ["UnknownFork 1.0", "Greenplum Database 6.8.1 build dev", "Debian"]) {
      expect(classifyTransactionalDdl(withTag(tag)), tag).toBe("not-guaranteed");
    }
  });

  test("handles synthetic meson builds and 32-bit native PostgreSQL strings", () => {
    expect(classifyTransactionalDdl("PostgreSQL 18.4 on x86_64-linux, compiled by gcc-13.3.0, 64-bit")).toBeUndefined();
    expect(
      classifyTransactionalDdl(
        "PostgreSQL 14.4 on i586-alpine-linux-musl, compiled by gcc (Alpine 11.2.1) 11.2.1, 32-bit",
      ),
    ).toBeUndefined();
  });
});

describe("refinementOf transactionalDdl", () => {
  const baseSession = {
    measuredMaintenance: () => undefined,
    routineGuard: () => true,
    explainFormat: () => undefined,
    transactionalDdl: () => undefined,
  };

  test("returns a transactionalDdl-only refinement even when no other refinements apply", () => {
    const refine = refinementOf({ ...baseSession, transactionalDdl: () => "not-guaranteed" });
    expect(refine).toEqual({ transactionalDdl: "not-guaranteed" });
    expect(checkRefinement(DECLARED_CALLS, refine)).toEqual([]);
    expect(transactionalDdlNotGuaranteed(refine)).toBe(true);
    expect(sessionCalls(DECLARED_CALLS, refine).console.transaction).toBe("offered");
  });

  test("omits transactionalDdl completely rather than stating undefined", () => {
    const withNoRefinements = refinementOf(baseSession);
    expect(withNoRefinements).toBeUndefined();

    const withExplainOnly = refinementOf({ ...baseSession, explainFormat: () => "postgres-json" });
    expect(withExplainOnly).toEqual({ explain: "postgres-json" });
    expect(Object.hasOwn(withExplainOnly as Refinement, "transactionalDdl")).toBe(false);
    expect(checkRefinement(DECLARED_CALLS, withExplainOnly)).toEqual([]);
    expect(transactionalDdlNotGuaranteed(withExplainOnly)).toBe(false);
  });

  test("preserves existing maintenance, routine-edit withdrawal, and explain refinements alongside transactionalDdl", () => {
    const refine = refinementOf({
      measuredMaintenance: () => ({
        vacuum: { perEntity: false, global: false },
        analyze: { perEntity: true, global: false },
        reindex: { perEntity: false, global: false },
      }),
      routineGuard: () => false,
      explainFormat: () => "postgres-text-analyze",
      transactionalDdl: () => "not-guaranteed",
    });

    expect(refine).toEqual({
      calls: { objects: { edit: "not-offered" } },
      maintenance: [
        { operation: "vacuum", perEntity: false, global: false },
        { operation: "analyze", perEntity: true, global: false },
        { operation: "reindex", perEntity: false, global: false },
      ],
      explain: "postgres-text-analyze",
      transactionalDdl: "not-guaranteed",
    });
    expect(checkRefinement(DECLARED_CALLS, refine)).toEqual([]);
    expect(transactionalDdlNotGuaranteed(refine)).toBe(true);
    expect(sessionCalls(DECLARED_CALLS, refine).console.transaction).toBe("offered");
  });
});
