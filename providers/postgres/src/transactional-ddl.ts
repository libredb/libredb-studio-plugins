import type { Refinement } from "@libredb/provider-sdk/calls";

export type TransactionalDdlRefinement = Refinement["transactionalDdl"];

/** Even a recognised build must not mask an incompatible engine elsewhere in the response. */
const INCOMPATIBLE_SERVER_MARKER = /cockroachdb|yugabyte|-yb(?:-|\b)|risingwave|materialize/i;

const RELEASE = /\d+\.\d+(?:\.\d+)?/.source;
const NATIVE_VERSION_TAG = /(?:(?:Debian|Ubuntu|Raspbian) [0-9][0-9A-Za-z.+~:-]*|Homebrew|Postgres\.app|[0-9a-f]{7,40})/
  .source;

const TARGET = / on [A-Za-z0-9_.-]+/.source;
const COMPILER = /, compiled by \S[^,\r\n]*, (?:32|64)-bit/.source;
const UNIX_BUILD = `${TARGET}${COMPILER}`;
const WINDOWS_BUILD = /, compiled by Visual C\+\+ build \d+, (?:32|64)-bit/.source;
const PRERELEASE = /\d+(?:devel|beta\d+|rc\d+)/.source;
// Debian's packages up to PostgreSQL 9.6 write their tag after the target, later ones after the release.
const NATIVE_TAG = `(?: \\(${NATIVE_VERSION_TAG}\\))?`;
const NATIVE_POSTGRES_VERSION = new RegExp(
  `^PostgreSQL (?:${RELEASE}|${PRERELEASE})${NATIVE_TAG}(?:${TARGET}${NATIVE_TAG}${COMPILER}|${WINDOWS_BUILD})$`,
);

const PERCONA = `- Percona (?:Distribution|Server for PostgreSQL ${RELEASE}(?: - Percona Distribution)?)`;
// OrioleDB's docker/Dockerfile repeats the PostgreSQL release after the ISO build time for testgres.
const ORIOLE = /OrioleDB beta \d+ PGTAG=\w[\w.-]*(?: alpine:\d+\.\d+\+[\w.-]+)?/.source;
const BUILD_TIME = / build:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}/.source;
const COMPATIBLE_VERSION = new RegExp(
  `^PostgreSQL (${RELEASE}) (?:${PERCONA}|${ORIOLE}(?:${BUILD_TIME}(?: \\1)?)?)${UNIX_BUILD}$`,
);

const PRODUCT_BUILD = /\d+(?:\.\d+)+(?:[-+][\w.-]+)? build /.source;
const BUILD_ID = /[\w.-]+/.source;
const COMPILED_ON = / compiled on [A-Z][a-z]{2} {1,2}\d{1,2} \d{4} \d{2}:\d{2}:\d{2}/.source;
const CLOUDBERRY = new RegExp(
  `^PostgreSQL ${RELEASE} \\((?:Apache Cloudberry|Cloudberry Database) ${PRODUCT_BUILD}${BUILD_ID}\\)${UNIX_BUILD}(?:${COMPILED_ON})?$`,
);

// Greenplum's version.c appends a name after the compilation timestamp.
const GREENPLUM_BUILD = `(?:${BUILD_ID}|commit:[0-9a-f]{40}(?: Open Source)?)`;
const BUILDER = / [A-Z][a-z]{1,39} [A-Z]\./.source;
const GREENPLUM = new RegExp(
  `^PostgreSQL ${RELEASE} \\(Greenplum Database ${PRODUCT_BUILD}${GREENPLUM_BUILD}\\)${UNIX_BUILD}(?:${COMPILED_ON}(?:${BUILDER})?)?$`,
);

/** Control characters, including CR and LF, rejected anywhere in a recognized version string. */
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

/**
 * Only a complete, recognised PostgreSQL build string keeps the manifest behaviour.
 * A server reporting the same text as PostgreSQL is indistinguishable here.
 * See docs/postgres.md for the rule and tests/unit/transactional-ddl.test.ts for sources.
 */
export function classifyTransactionalDdl(version: string | undefined): TransactionalDdlRefinement {
  if (typeof version !== "string" || CONTROL_CHARACTER.test(version) || INCOMPATIBLE_SERVER_MARKER.test(version)) {
    return "not-guaranteed";
  }
  // Product names belong in the release description, never in the target or compiler.
  const target = version.indexOf(" on ");
  if (target !== -1 && /greenplum|cloudberry|percona|orioledb/i.test(version.slice(target))) {
    return "not-guaranteed";
  }
  return NATIVE_POSTGRES_VERSION.test(version) ||
    COMPATIBLE_VERSION.test(version) ||
    GREENPLUM.test(version) ||
    CLOUDBERRY.test(version)
    ? undefined
    : "not-guaranteed";
}
