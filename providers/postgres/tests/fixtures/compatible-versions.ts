const review = "https://github.com/libredb/libredb-studio-plugins/pull/474#pullrequestreview-6578005668";

export const COMPATIBLE_VERSIONS = [
  {
    server: "Percona Distribution 16",
    version:
      "PostgreSQL 16.16 - Percona Distribution on x86_64-pc-linux-gnu, compiled by gcc (GCC) 14.2.1 20250110 (Red Hat 14.2.1-13), 64-bit",
    source: review,
  },
  {
    server: "Greenplum 7.1.0",
    version:
      "PostgreSQL 12.12 (Greenplum Database 7.1.0 build commit:e7c2b1f14bb42a1018ac57d14f4436880e0a0515) on x86_64-pc-linux-gnu, compiled by gcc (GCC) 8.5.0 20210514 (Red Hat 8.5.0-18), 64-bit compiled on Jan 19 2024 06:39:45 Bhuvnesh C.",
    source: "https://cloud.tencent.com/developer/article/2390955",
  },
  {
    server: "Greenplum 7.0.0 Open Source",
    version:
      "PostgreSQL 12.12 (Greenplum Database 7.0.0 build commit:0a7a3566873325aca1789ae6f818c80f17a9402d Open Source) on x86_64-pc-linux-gnu, compiled by gcc (GCC) 8.5.0 20210514 (Red Hat 8.5.0-18), 64-bit compiled on Sep 20 2023 23:29:19 Bhuvnesh C.",
    source: "https://www.modb.pro/db/1711559159504789504",
  },
];

// Prefixes from https://github.com/libredb/libredb-studio-plugins/pull/474#pullrequestreview-6568143565
// and endings from the follow-up review. Only the intervening details are synthetic.
export const PARTIAL_VERSIONS = [
  {
    server: "OrioleDB beta 19 (synthetic PGTAG and Alpine metadata)",
    version:
      "PostgreSQL 18.6 OrioleDB beta 19 PGTAG=patches18_2 alpine:3.21+clang build:2026-12-30T21:06:19+00:00 18.6 on x86_64-pc-linux-musl, compiled by Alpine clang version 19.1.4, 64-bit",
    source: review,
  },
  {
    server: "Greenplum 7.1.0 dev (synthetic target and compiler)",
    version:
      "PostgreSQL 12.12 (Greenplum Database 7.1.0 build dev) on x86_64-linux, compiled by gcc, 64-bit compiled on Dec 30 2026 08:37:37 Bhuvnesh C.",
    source: review,
  },
];
