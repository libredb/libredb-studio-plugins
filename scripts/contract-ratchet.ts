#!/usr/bin/env bun
/**
 * The contract ratchet: counters of the provider contract's shape that may only fall, held to the committed baseline
 * `scripts/contract-ratchet.baseline.json`: the contract members exactly one shipped engine or package states, the
 * stamped member entries no review has classified, and the members the SDK's smallest valid manifest must state.
 * `scripts/tests/guards/contract-ratchet.test.ts` measures the working tree and holds it to the baseline, so a change
 * that adds a member one engine alone states fails, and a change that removes one fails too until it rewrites the
 * baseline, so an improvement can never be undone silently.
 *
 * Ported from the contract half of libredb-studio's scripts/isolation-ratchet.ts at 5422b92b1, which measured it over
 * the provider packages Studio then held, until the repository split moved them here. What did not come: Studio's
 * legacy engine declarations and grant register rows, which no longer exist, so every shipped engine is an engine of a
 * provider package's manifest, and a pending second consumer is always a packaged engine whose reason cites its issue.
 *
 * Run: bun scripts/contract-ratchet.ts [--write]
 * With no argument it prints every gate counter and the report counter `contract.singleConsumerMembers.raw` (the gate
 * plus the members a pending entry excuses), one per line, then three JSON object tokens for review:
 * `report contract.singleConsumerMembers.consumers`, each single-consumer member to the engine or package stating it,
 * `report contract.secondConsumerPending.members`, each member a `SECOND_CONSUMER_PENDING` entry excuses to the one
 * stating it now, and `report contract.branchForms.consumers`, each branch form member to the sorted engines or
 * packages stating it.
 * `--write` (as `bun run contract:ratchet:write`) writes the baseline, and refuses, writing nothing, when a pending
 * second consumer, a stamped member entry or a never-converted segment is stale, when a stamped member has no entry,
 * or when any gate counter or member is worse than the committed baseline: the command never raises a gate counter. It
 * writes when no baseline exists yet. A baseline that does not parse is refused by `--write` too.
 *
 * The shipped engines and packages: every `providers/<name>/libredb-provider.json`, a provider directory holding a
 * file but no manifest refused by name; the schema is `SCHEMA_FILE`, compiled with ajv's 2020-12 entry in strict mode
 * as the SDK's `compileManifestValidator` compiles it. A tree without the schema reads no contract member, no pending
 * entry, no stamped member entry and no never-converted segment.
 *
 * - Contract members: each connection field name of the closed vocabulary (`engines[].connection.fields=<name>`),
 *   each property or nullable member the schema walk reaches from the root, and each branch of a `oneOf` or `anyOf`
 *   (a branch form, `<path>|<discriminator>`). A member under `engines[]` counts engines; any other counts packages. A
 *   field an engine declares for itself (`#/$defs/declaredFieldName`) is the engine's own name, no member of the
 *   contract. A member is counted by what its consumers state, not by its spelling, so making a required member
 *   optional, its none value refused by its shape and left out where the engine has none, never moves the count.
 *   Stating is holding the member at least once with a value other than its none value. An optional or nullable
 *   member's none value is null (its absence, or an explicit null). A required member's none value is read among null,
 *   `false` and `[]` from what each schema the walk reaches at its path admits, as the validator answers: null when
 *   every one admits null; else the one value every one admits alone; a required member with no such value is no path
 *   member, and `0`, `""` and `{}` are values, never none. The walk refuses by name, so a schema it cannot read never
 *   counts as fewer members: a recursive definition, a reference not of the form `#/$defs/<name>` or naming no member,
 *   an applicator keyword it does not read (`UNREAD_KEYWORDS`), two branches of one node with one name, two `oneOf` or
 *   `anyOf` nodes at one path, a declared name branch beside a branch that is not a reference alone, a schema it never
 *   reaches `engines[]` or `engines[].connection.fields[]` in, a node at the field names holding no string enum, a
 *   schema with a branch form and no string `$id` or that ajv refuses, and a stated value no branch of its node
 *   accepts or that two branches of a `oneOf` accept.
 * - Pending second consumers: `SECOND_CONSUMER_PENDING`, a closed list of reviewed claims `{ member, engines, reason }`
 *   that a single-consumer member gains its second consumer when the named engines state it, each `reason` citing the
 *   open GitHub issue for that engine's statement of it as `#<number>` or `<owner>/<repository>#<number>` (the ratchet
 *   reads the reference's form only). An entry excuses its member while it has one consumer. It is stale and fails,
 *   excusing nothing, when its member does not have exactly one consumer, when it names no engine, an id that is no
 *   shipped engine or an engine that states the member, when its reason cites no issue, or when it repeats an earlier
 *   entry's member.
 * - Stamped members: a required contract member with a none value that at least one shipped engine or package holds
 *   only at its none value, however many state it: the shape of a fact some engines need, made required and stamped at
 *   its none value on the others, where the optional-fact rule in `$defs/engineDeclaration`'s description would leave
 *   it out. Each one outside the never-converted segments that no `STAMPED_MEMBERS` entry names is refused by name,
 *   collected in `Measurement.stamped`, so it fails the working tree test and `--write`.
 * - Never-converted segments: `NEVER_CONVERTED_SEGMENTS`, a closed list of parts of the engine declaration, each with
 *   its reason, whose stamped required members need no `STAMPED_MEMBERS` entry, since each is held by its own review.
 *   A member is under a segment when it equals it or continues it with `.`, `[]` or `{}`. A segment that is no member
 *   the walk reaches is stale and fails.
 * - Stamped member entries: `STAMPED_MEMBERS`, a closed list of reviewed verdicts `{ member, fails, probe, reason }`,
 *   sorted by member. `fails` names the test of the rule the member fails (`one spelling`, `direction` or `history`),
 *   and `probe` the test, by file and title, that shows it; or `fails` is `unclassified`, with no probe. An entry may
 *   name any required member with a none value. It is stale and fails when its member is no required member with a
 *   none value, when it lies under a never-converted segment, when it repeats an earlier entry's member, when its
 *   reason is empty, when an unclassified entry names a probe, and when a classified entry names none or names a probe
 *   whose file or title is not of its form (`probeProblem`): a probe in this repository is test code under
 *   `TEST_ROOTS` that the tree holds with the title as a whole quoted literal; a probe in libredb-studio, where the
 *   readers of most members live, is a test file under its `tests/`, held by form only, since this tree cannot read it.
 *
 * Gate counters, in the baseline, all only fall:
 * - `contract.singleConsumerMembers`: the contract members exactly one shipped engine or package states, less those a
 *   pending second consumer excuses. A new optional fact one engine states raises it: when a named engine will state
 *   it too under an open issue, a `SECOND_CONSUMER_PENDING` entry excuses it; otherwise the baseline is rewritten in
 *   review, the commit and pull request bodies naming the member and why the contract needs it.
 * - `contract.unclassifiedStampedMembers`: the `STAMPED_MEMBERS` entries that are `unclassified` and not stale.
 * - `contract.smallestEngineMembers`: the members the one engine of the SDK's smallest valid manifest
 *   (`SMALLEST_MANIFEST_FILE`) states, nested members included, each name once. A tree without the file counts none.
 * The baseline also holds what stands behind each counter: `contract.singleConsumerMembers` as a table of each member
 * to the one engine or package stating it, and the names of the other two. A member the baseline does not hold is
 * refused even at an unchanged count, a single-consumer member whose one consumer changed is refused naming both,
 * and a member that is gone is an improvement to take in.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import Ajv2020, { type ValidateFunction } from "ajv/dist/2020.js";

/** The committed baseline, relative to the repository root. */
export const BASELINE_FILE = "scripts/contract-ratchet.baseline.json";

/** The sentence every refusal of an improvement ends with. */
export const REGENERATE_SENTENCE = "run bun run contract:ratchet:write and commit the result";

const HEADER = "Generated by bun run contract:ratchet:write from scripts/contract-ratchet.ts; never edit by hand.";
const PARSE_SUFFIX = "; the file is generated by bun run contract:ratchet:write and never edited by hand";
const USAGE = "Usage: bun scripts/contract-ratchet.ts [--write]";
const REPOSITORY_ROOT = path.resolve(import.meta.dir, "..");

/** The provider manifest schema the walk reads. */
export const SCHEMA_FILE = "sdk/src/manifest/manifest.schema.json";

/** The SDK's smallest valid manifest, whose one engine `contract.smallestEngineMembers` counts. */
export const SMALLEST_MANIFEST_FILE = "sdk/src/manifest/smallest-manifest.json";

/** A file of a provider directory: `providers/<name>/...`. */
const PROVIDER_FILE = /^providers\/([^/]+)\//;

/** A gate counter, held to the baseline; each may only fall. */
const GATE_COUNTERS = [
  "contract.singleConsumerMembers",
  "contract.unclassifiedStampedMembers",
  "contract.smallestEngineMembers",
] as const;
type GateCounter = (typeof GATE_COUNTERS)[number];

/** The name lists behind two gate counters. */
const NAME_LISTS = ["contract.unclassifiedStampedMemberNames", "contract.smallestEngineMemberNames"] as const;
type NameList = (typeof NAME_LISTS)[number];

/** The table behind `contract.singleConsumerMembers`: each member to its one consumer. */
const SINGLE_TABLE = "contract.singleConsumerMemberTable";

/** The committed baseline: every gate counter and what stands behind each. */
export interface Baseline {
  readonly counters: Readonly<Record<GateCounter, number>>;
  readonly singleConsumers: Readonly<Record<string, string>>;
  readonly names: Readonly<Record<NameList, readonly string[]>>;
}

/** A measurement of a tree. */
export interface Measurement {
  readonly baseline: Baseline;
  /** The single-consumer members before any pending entry excuses one: the gate plus the excused members. */
  readonly raw: number;
  /** The stale entries of the reviewed lists, each naming its list and entry. */
  readonly stale: readonly string[];
  /** The refusal of each stamped member outside the never-converted segments that no `STAMPED_MEMBERS` entry names. */
  readonly stamped: readonly string[];
  /** Each member a `SECOND_CONSUMER_PENDING` entry excuses, to the one engine or package stating it now. */
  readonly pendingConsumers: Readonly<Record<string, string>>;
  /** Each branch form member, by name, to the sorted engines or packages stating it. */
  readonly branchForms: Readonly<Record<string, readonly string[]>>;
}

/**
 * A reviewed claim that a contract member one shipped engine or package states will gain its second consumer when the
 * named engines state it; `reason` cites the open issue for that statement as `#<number>`, perhaps after
 * `<owner>/<repository>`.
 */
export interface SecondConsumerPending {
  readonly member: string;
  readonly engines: readonly string[];
  readonly reason: string;
}

/**
 * A reviewed verdict on a required contract member with a none value: the test of the optional-fact rule in
 * `$defs/engineDeclaration`'s description that keeps it required (`one spelling`, `direction` or `history`), with the
 * test whose title shows it (`probe`) and one sentence of reason; or `unclassified`, with no probe.
 */
export interface StampedMember {
  readonly member: string;
  readonly fails: "one spelling" | "direction" | "history" | "unclassified";
  readonly probe?: { readonly file: string; readonly test: string };
  readonly reason: string;
}

/**
 * A part of the engine declaration whose stamped required members need no `STAMPED_MEMBERS` entry, held by its own
 * review, with the reason.
 */
export interface NeverConvertedSegment {
  readonly segment: string;
  readonly reason: string;
}

/** The reviewed lists a measurement takes besides the tree. */
export interface ContractLists {
  readonly secondConsumerPending: readonly SecondConsumerPending[];
  readonly stampedMembers: readonly StampedMember[];
  readonly neverConvertedSegments: readonly NeverConvertedSegment[];
}

/** A tree to measure: its file paths, relative to the root with forward slashes, and a reader for them. */
export interface Tree {
  readonly files: readonly string[];
  readonly read: (file: string) => string;
}

/**
 * The reviewed claims that a single-consumer contract member gains its second consumer with a packaged engine's
 * statement of it, by its issue.
 */
export const SECOND_CONSUMER_PENDING: readonly SecondConsumerPending[] = [];

/**
 * The reviewed verdicts on stamped required members, sorted by member: each stamped member outside the never-converted
 * segments needs an entry, and an `unclassified` one raises `contract.unclassifiedStampedMembers`.
 */
export const STAMPED_MEMBERS: readonly StampedMember[] = [
  {
    member: "engines[].agent.overlay.dialect.catalogCapture",
    fails: "direction",
    probe: {
      file: "tests/unit/lib/agent/context-snapshot.test.ts",
      test: "a dialect that states a catalog capture grounds through its composed reads on the read-only statement session, and one that states none leaves that session for the provider's inventory",
    },
    reason:
      "At its none, null, the grounding read leaves the read-only statement session for the provider's inventory on the metadata session, silently.",
  },
  {
    member: "engines[].agent.overlay.planning.relations",
    fails: "one spelling",
    probe: {
      file: "tests/unit/lib/agent/package-sql-overlay.test.ts",
      test: "a package's declared planning rules are its run's grounding over the family's, composed once per record, and read only under its language grant",
    },
    reason:
      "Its none, false, is a claim against the family's true, so a member left out would read as a positive value.",
  },
  {
    member: "engines[].connection.agentCredential.supersededBy",
    fails: "direction",
    probe: {
      file: "tests/unit/seed/types.test.ts",
      test: "refuses an agent credential beside a field the provider signs in with in preference, and not without it",
    },
    reason:
      "At its none, an empty list, the seed refusal of an agent credential beside a superseding field is skipped.",
  },
  {
    member: "engines[].connection.billedCompute.fields",
    fails: "direction",
    probe: {
      file: "tests/unit/db/billed-compute.test.ts",
      test: "a named billed compute answers true where a listed field holds text",
    },
    reason:
      "At its none, an empty list, a connection that names billed compute by a field is sent the background checks that resume it.",
  },
  {
    member: "engines[].connection.credentialWarnings[].access",
    fails: "direction",
    probe: {
      file: "tests/unit/lib/db/credential-warnings.test.ts",
      test: "a jwt entry warns of an access it names that the token holds, and an entry naming no access warns of none",
    },
    reason: "At its none, an empty list, a credential caution is withheld.",
  },
  {
    member: "engines[].connection.declaredFields[].agentIdentity",
    fails: "direction",
    probe: {
      file: "tests/unit/lib/declared-field-roles.test.ts",
      test: "a declared field marked as agent identity moves the agent's connection identity, so two connections differing only in it are told apart, and an unmarked one does not",
    },
    reason:
      "At its none, false, the field is not framed, so two connections differing only in it share one agent identity.",
  },
  {
    member: "engines[].connection.declaredFields[].cacheKey",
    fails: "direction",
    probe: {
      file: "tests/unit/lib/db/provider-cache-key.test.ts",
      test: "a declared field stored as secret or stating cacheKey true splits the key, and a granted readable one stating false does not",
    },
    reason:
      "At its none, false, a field Studio stores readable is not framed, so two connections differing only in it share one cached provider.",
  },
  {
    member: "engines[].connection.declaredFields[].dialog.control.offerNone",
    fails: "direction",
    probe: {
      file: "tests/unit/lib/db/connection-form-of.test.ts",
      test: "a select that offers no None choice starts at a value the user did not pick, and one that offers it starts empty",
    },
    reason: "At its none, false, the dialog starts and saves a value the user did not choose.",
  },
  {
    member: "engines[].connection.declaredFields[].fingerprint",
    fails: "direction",
    probe: {
      file: "tests/unit/lib/declared-field-roles.test.ts",
      test: "a declared field marked as fingerprint frames the fingerprint, so two servers differing only in it digest differently, and an unmarked one does not",
    },
    reason: "At its none, false, the field is not framed, so an edit plan sealed for one server verifies on another.",
  },
  {
    member: "engines[].connection.hostPathFields",
    fails: "direction",
    probe: {
      file: "tests/unit/lib/provider-host/open-context.test.ts",
      test: "a record that offers host files is handed the files core admitted for its host path fields, and never their raw values",
    },
    reason: "At its none, an empty list, the reserved-path refusal is skipped and the raw path is handed over.",
  },
  {
    member: "engines[].connection.opensLocalFile",
    fails: "direction",
    probe: {
      file: "tests/unit/lib/provider-host/open-context.test.ts",
      test: "a database path that names Studio's storage is refused for an engine granted a local file, and handed on for one that is not",
    },
    reason:
      "At its none, false, under a row that grants no local file, the reserved-path refusal is skipped and the name is handed on as a field.",
  },
  {
    member: "engines[].connection.tls.modes",
    fails: "one spelling",
    probe: {
      file: "tests/unit/lib/provider-host/open-context.test.ts",
      test: "an engine that lists no TLS mode is refused every ssl a connection sets, and one that lists the mode is handed it",
    },
    reason:
      "Its none, an empty list, states that the engine takes no TLS, while the reading natural to a member left out is every mode, which most engines state.",
  },
  {
    member: "engines[].editor.consentDeadline",
    fails: "direction",
    probe: {
      file: "tests/components/agent/ConsentCard.test.tsx",
      test: "an engine whose entry states no deadline is not told one, and neither is an unresolved one",
    },
    reason:
      "At its none, null, the consent card states only the shared terms, a bound that is false for an engine that kills a long read.",
  },
  {
    member: "engines[].editor.dialect",
    fails: "direction",
    probe: {
      file: "tests/unit/db/dialect-gates-registry.test.ts",
      test: "a JSON language with no dialect row is offered code, the count and the SQL export, and a row withholding them withholds each",
    },
    reason:
      "At its none, null, the language's rule offers code generation and the count, and the result export writes Studio's shared SQL.",
  },
  {
    member: "engines[].editor.dialect.generators.select.members",
    fails: "direction",
    probe: {
      file: "tests/unit/lib/query-generators-dialect-templates.test.ts",
      test: "a request template with no constant member writes a request with none",
    },
    reason:
      "At its none, an empty list, Studio writes a request with no constant, and what it reads is the provider's own reader's answer, not shown to Studio.",
  },
  {
    member: "engines[].editor.dialect.generators.select.objectMember",
    fails: "direction",
    probe: {
      file: "tests/unit/lib/query-generators-dialect-templates.test.ts",
      test: "a request template with no object member writes a request that names no object",
    },
    reason:
      "At its none, null, Studio writes a request without the object's name, which an engine's own reader need not refuse.",
  },
  {
    member: "engines[].editor.dialect.generators.table.members",
    fails: "direction",
    probe: {
      file: "tests/unit/lib/query-generators-dialect-templates.test.ts",
      test: "a request template with no constant member writes a request with none",
    },
    reason:
      "At its none, an empty list, Studio writes a request with no constant, and what it reads is the provider's own reader's answer, not shown to Studio.",
  },
  {
    member: "engines[].editor.dialect.generators.table.objectMember",
    fails: "direction",
    probe: {
      file: "tests/unit/lib/query-generators-dialect-templates.test.ts",
      test: "a request template with no object member writes a request that names no object",
    },
    reason:
      "At its none, null, Studio writes a request without the object's name, which an engine's own reader need not refuse.",
  },
  {
    member: "engines[].editor.language.completionData.positions[].typed.run",
    fails: "direction",
    probe: {
      file: "sdk/tests/completion/positions.test.ts",
      test: "a position that reads no run is passed over inside a run, and the names it offers there are not offered",
    },
    reason:
      "At its none, false, only the last match is read as typed, so inside a run the position is passed over and a later one answers with another offer, or none does.",
  },
  {
    member: "engines[].editor.language.tokenizerData.ignoreCase",
    fails: "one spelling",
    probe: {
      file: "sdk/tests/tokenizer/tokenize.test.ts",
      test: "a word list is read case-blind only under ignoreCase",
    },
    reason:
      "Its none, false, is a lexical fact, that letters are read case-sensitively, which colours a line otherwise.",
  },
  {
    member: "engines[].facets.maintenanceSpecs[].confirmation",
    fails: "direction",
    probe: {
      file: "tests/unit/db/maintenance-entity-operations.test.ts",
      test: "a session's spec that states a confirmation asks for it at its control, and one that states none asks for no typed name",
    },
    reason:
      "At its none, null, the typed confirmation is not asked: the card takes the plain one and a row is sent on its button.",
  },
  {
    member: "engines[].facets.maintenanceSpecs[].kinds",
    fails: "one spelling",
    probe: {
      file: "tests/unit/db/maintenance-entity-operations.test.ts",
      test: "an operation that names its kinds is listed for a row of those kinds, and for a caller that names no kind",
    },
    reason: "Its none, null, means every relation kind, so a member left out would offer more.",
  },
  {
    member: "engines[].facets.maintenanceSpecs[].preview",
    fails: "direction",
    probe: {
      file: "tests/unit/db/maintenance-entity-operations.test.ts",
      test: "a typed target and a preview travel with the answer, each on its own",
    },
    reason: "At its none, false, a per-row operation is sent on one click, skipping the preview's confirmation.",
  },
  {
    member: "engines[].mcp.agentCredentialRequired",
    fails: "direction",
    probe: {
      file: "tests/unit/db/claim-grants.test.ts",
      test: "a claim whose restrictive value is true is granted true where the request or the record is, or no record exists: %s, request %p, record %p",
    },
    reason:
      "At its none, false, MCP reads the engine under the connection's own login and a connection with no agent credential is not refused; its absence cannot read true, since the validator refuses that beside no seed agent credential.",
  },
  {
    member: "engines[].migrationDdl.modifyColumn.restate.removeDroppedDefault",
    fails: "direction",
    probe: {
      file: "tests/unit/schema-diff/declared-column-statements.test.ts",
      test: "an engine whose restated change removes nothing writes one statement for a dropped default",
    },
    reason: "At its none, null, a migration silently keeps a dropped default.",
  },
  {
    member: "engines[].migrationDdl.transactionWrapper",
    fails: "direction",
    probe: {
      file: "tests/unit/db/migration-ddl/compose.test.ts",
      test: "a migration is written inside the transaction wrapper the engine states, and unwrapped where it states none",
    },
    reason:
      "At its none, null, a written migration is not wrapped in a transaction, so an engine whose DDL is transactional is left half applied when a statement fails.",
  },
  {
    member: "engines[].objects.agentWalkScope",
    fails: "direction",
    probe: {
      file: "tests/unit/db/container-walk.test.ts",
      test: "no scope keeps the whole enumeration and leaves nothing unread",
    },
    reason: "At its none, null, the agent's grounding walk reads every container.",
  },
  {
    member: "engines[].objects.agentWalkScope.whenNoDefault.skip",
    fails: "direction",
    probe: {
      file: "tests/unit/db/container-walk.test.ts",
      test: "no deepest default and one parent default reads that parent's children in walk order, minus the skipped",
    },
    reason: "At its none, an empty list, the agent's walk reads more containers.",
  },
  {
    member: "engines[].objects.containerLevels",
    fails: "direction",
    probe: {
      file: "sdk/tests/calls/request.test.ts",
      test: "a container no path shape of the object model's levels admits is refused at its pointer, under exact and prefixes alike",
    },
    reason:
      "Its none, an empty list, admits only the root container, which a stated level refuses, so the two values address disjoint paths.",
  },
  {
    member: "engines[].objects.containerNameSpelling",
    fails: "one spelling",
    probe: {
      file: "tests/unit/lib/query-generators.test.ts",
      test: "a container the engine spells itself is written as its parts, and one with no spelling is quoted whole",
    },
    reason:
      "Its none, null, is the reading that every segment is a raw name, and Studio writes another address under it.",
  },
  {
    member: "engines[].objects.containersNameKinds",
    fails: "direction",
    probe: {
      file: "tests/unit/db/container-walk.test.ts",
      test: "an engine that does not declare containersNameKinds is never asked, and its named containers keep every kind",
    },
    reason:
      "At its none, false, a named container is read for every kind and the refusal of one its parent's listing lacks is skipped.",
  },
  {
    member: "engines[].objects.objectKinds[].enumeratedBy",
    fails: "one spelling",
    probe: {
      file: "tests/unit/db/object-kinds.test.ts",
      test: "a kind the Keys panel enumerates leaves the enumerable kinds and stays among the declared ones",
    },
    reason:
      "Its none, null, is the positive reading that the object tree enumerates the kind, so a member left out would put a key browser kind's names in the tree, the inventory, the agent and MCP.",
  },
  {
    member: "engines[].objects.objectKinds[].machineNames",
    fails: "direction",
    probe: {
      file: "tests/unit/db/object-kinds.test.ts",
      test: "only an explicit withheld keeps a kind's names off machine surfaces",
    },
    reason: "At its none, null, a kind's names reach machine surfaces unmasked.",
  },
  {
    member: "engines[].objects.schemaDiffScope",
    fails: "direction",
    probe: {
      file: "tests/components/SchemaDiff.test.tsx",
      test: "an engine with no scope still reads every container, as before",
    },
    reason: "At its none, null, a schema diff reads every container the connection reaches.",
  },
  {
    member: "engines[].objects.tablesAreDerivedGroupings",
    fails: "direction",
    probe: {
      file: "tests/unit/db/dialect-gates-registry.test.ts",
      test: "a SQL engine whose rows are objects is offered the count, and one whose tables are derived groupings is not",
    },
    reason:
      "At its none, false, Studio offers the count, the profile and per-row maintenance on rows that are no objects it can address.",
  },
  {
    member: "engines[].safeguards.metadataOnly",
    fails: "direction",
    probe: {
      file: "tests/unit/lib/provider-host/core/console.test.ts",
      test: "a package's read-only answer is held to its declared metadata-only columns and kinds, and refused whole otherwise",
    },
    reason:
      "At its none, null, the host holds no read-only answer to a declared operation's columns and kinds, so an answer that carries a stored value is served.",
  },
  {
    member: "engines[].sqlStatements.constantPredicate",
    fails: "one spelling",
    probe: {
      file: "tests/unit/lib/query-generators.test.ts",
      test: "an explicit true and an absent declaration both keep WHERE 1=1",
    },
    reason:
      "Its none, false, is the claim that the engine has no constant predicate, while the reading natural to a member left out, and what its schema and the capability left out read, is true.",
  },
  {
    member: "engines[].sqlStatements.identifierQuoting",
    fails: "direction",
    probe: {
      file: "tests/unit/lib/query-generators.test.ts",
      test: "a SELECT quotes a name in the quoting the engine's statement facts state, and in double quotes where they state none",
    },
    reason:
      "At its none, null, Studio writes a name in its shared double quotes, which an engine quoting in backticks reads in a select list as a string, with no error.",
  },
  {
    member: "engines[].sqlStatements.multiRowInsert",
    fails: "one spelling",
    probe: {
      file: "tests/unit/data-import-functions.test.ts",
      test: "writes one INSERT per row where the engine declares no multi-row insert",
    },
    reason:
      "Its none, false, is the claim that the engine takes one row per INSERT, while the reading natural to a member left out, and what its schema and the capability left out read, is true.",
  },
  {
    member: "engines[].sqlStatements.previewTimeWindow",
    fails: "direction",
    probe: {
      file: "tests/unit/lib/query-generators.test.ts",
      test: "a capability set without previewTimeWindow is unchanged",
    },
    reason: "At its none, null, Studio writes its shared unwindowed preview, which the engine answers silently.",
  },
  {
    member: "engines[].sqlStatements.requestFunctions",
    fails: "direction",
    probe: {
      file: "tests/unit/lib/query-generators.test.ts",
      test: "a tree click writes Studio's shared SELECT where the engine's statement facts name no request functions, and is refused in the browser where they name its package's",
    },
    reason:
      "At its none, null, Studio writes and runs its shared SELECT, which an engine needing its own request answers with a wrong or unsafe result and no error.",
  },
  {
    member: "engines[].sqlText.completion.formatSegment",
    fails: "direction",
    probe: {
      file: "tests/unit/sql-completions.test.ts",
      test: "a completion that states its quoting delimits a reserved or mixed-case name, and one that states none writes it as the connection quotes it",
    },
    reason:
      "At its none, null, a suggested name is written in the connection's shared quoting, which leaves a reserved word bare.",
  },
  {
    member: "engines[].sqlText.readsSqlText",
    fails: "one spelling",
    probe: {
      file: "tests/unit/db/claim-grants.test.ts",
      test: "a SQL text claim is granted from the engine's register row only for the grammar that row reviewed, and at its restrictive value otherwise",
    },
    reason:
      "Its none, false, is the claim that loosens the confirmation gate, while the reading natural to a member left out is true, the value Studio grants without a row.",
  },
  {
    member: "engines[].sqlText.redaction.nameQuote",
    fails: "one spelling",
    probe: {
      file: "tests/unit/lib/query-events/redact.test.ts",
      test: "a SQL redaction keeps a name in the name quote its engine states, and masks it as a literal under a name quote of null",
    },
    reason:
      "Its none, null, is how the grant record and the register spell a SQL redaction with no name quote, and the claim is compared with that record by ===, so a member left out would spell one redaction two ways.",
  },
  {
    member: "engines[].sqlText.updateTarget.dashCommentNeedsSeparator",
    fails: "direction",
    probe: {
      file: "tests/unit/sql/update-target.test.ts",
      test: "refuses a dash run that is only a comment on some engines",
    },
    reason: "At its none, false, Studio reads a dash run as a comment and skips a refusal.",
  },
  {
    member: "engines[].sqlWriting.export.bareSpelling",
    fails: "direction",
    probe: {
      file: "tests/unit/lib/export/result-export.test.ts",
      test: "a bare type name the engine states a spelling for is declared in that spelling, and one where it states none is declared bare",
    },
    reason:
      "At its none, an empty list, a CREATE TABLE export declares a bare type name the engine narrows below the value its driver hands back, accepted silently.",
  },
  {
    member: "engines[].sqlWriting.export.compositeLiterals.map",
    fails: "direction",
    probe: {
      file: "tests/unit/lib/export/declared-composite-literals.test.ts",
      test: "a binary or text cell in a container column, and the cells of an engine stating no composite form, are written by the generic writer",
    },
    reason:
      "At its none, null, the generic writer writes the cell of a map column as JSON text, which an engine that has one can store as another value with no error.",
  },
  {
    member: "engines[].sqlWriting.export.compositeLiterals.row",
    fails: "direction",
    probe: {
      file: "tests/unit/lib/export/declared-composite-literals.test.ts",
      test: "a binary or text cell in a container column, and the cells of an engine stating no composite form, are written by the generic writer",
    },
    reason:
      "At its none, null, the generic writer writes the cell of a row column as JSON text, which an engine that has one can store as another value with no error.",
  },
  {
    member: "engines[].sqlWriting.export.standsAlone",
    fails: "direction",
    probe: {
      file: "tests/unit/lib/export/result-export.test.ts",
      test: "a declared type the engine states stands alone is declared as it is, and one where it states none is re-spelled from its family",
    },
    reason:
      "At its none, an empty list, Studio re-spells every declared type from its family, which the engine accepts as another type than the data's, silently.",
  },
  {
    member: "engines[].sqlWriting.export.typedLiteral",
    fails: "direction",
    probe: {
      file: "tests/unit/lib/export/result-export.test.ts",
      test: "a cell the engine's typed literal writes is written by it, and one where it states none is written by the generic writer",
    },
    reason:
      "At its none, null, the generic writer writes the cell, which an engine reading the literal through a session setting can store as another value with no error.",
  },
  {
    member: "engines[].sqlWriting.forms.createTable.autoIncrement.sequence",
    fails: "direction",
    probe: {
      file: "tests/components/CreateTableModal.test.tsx",
      test: "duckdb creates the sequence its default reads, ahead of the table",
    },
    reason: "At its none, false, the form writes a key the engine accepts with no generated value.",
  },
  {
    member: "engines[].sqlWriting.inlineEdit.boundEdit",
    fails: "direction",
    probe: {
      file: "tests/hooks/use-inline-editing.test.ts",
      test: "an edited value is written through the package's bound edit where the engine names one, and bound unchanged where it names none",
    },
    reason:
      "At its none, null, an edited value is bound unchanged, which an engine reading the text through a session setting can store as another value with no error.",
  },
  {
    member: "engines[].sqlWriting.inlineEdit.exactDecimalTypeNames",
    fails: "direction",
    probe: {
      file: "tests/hooks/use-inline-editing.test.ts",
      test: "a DATE key and a rounded DECIMAL key are refused where the engine names their types instant and exact decimal, and carried back where it names none",
    },
    reason:
      "At its none, an empty list, the inline edit skips its refusal of a decimal key the driver rounded, which can address the neighbouring row.",
  },
  {
    member: "engines[].sqlWriting.inlineEdit.instantTypeNames",
    fails: "direction",
    probe: {
      file: "tests/hooks/use-inline-editing.test.ts",
      test: "a DATE key and a rounded DECIMAL key are refused where the engine names their types instant and exact decimal, and carried back where it names none",
    },
    reason:
      "At its none, an empty list, the inline edit skips its refusal of a key the driver rendered from an instant, whose sub-second part is gone.",
  },
  {
    member: "engines[].sqlWriting.placeholder",
    fails: "direction",
    probe: {
      file: "tests/hooks/use-inline-editing.test.ts",
      test: "an edited value is bound where the engine states its placeholder, and quoted into the statement where it states none",
    },
    reason:
      "At its none, null, an edited value is quoted into the statement in place of a bind, its safety resting on the literal writer alone.",
  },
  {
    member: "engines[].sqlWriting.temporalLiteral",
    fails: "direction",
    probe: {
      file: "tests/unit/db/sql-writing/compose.test.ts",
      test: "a temporal literal stated as data writes a text of its kind's ISO shape through its template, and answers none for any other",
    },
    reason:
      "At its none, null, a date or timestamp text is quoted plainly, which a session setting can misread with no error.",
  },
  {
    member: "engines[].sqlWriting.temporalLiteral.date",
    fails: "direction",
    probe: {
      file: "tests/unit/db/sql-writing/compose.test.ts",
      test: "a temporal literal stated as data writes a text of its kind's ISO shape through its template, and answers none for any other",
    },
    reason: "At its none, null, a date is quoted plainly, which a session setting can misread.",
  },
];

/**
 * The never-converted segments, matching a member equal to the segment or under it (`<segment>.`, `<segment>[]`,
 * `<segment>{}`): a required member stamped there needs no entry, since each segment is held by its own review. A
 * member a grant may leave out is read at its none, and each grant member still required has a none that loosens what
 * the row grants, or no restrictive value; a stamped required member under one of the three digest-pinned segments needs no entry, since a member added or converted there restates every grant's
 * digest in a commit a reviewer reads.
 */
export const NEVER_CONVERTED_SEGMENTS: readonly NeverConvertedSegment[] = [
  {
    segment: "engines[].grants",
    reason:
      "the grant review record: a member a grant may leave out is read at its none, and each member still required has a none that loosens what the row grants, or no restrictive value",
  },
  {
    segment: "engines[].sqlText.grammar",
    reason:
      "lexical facts pinned by the grammar digest, grammarSha256: a member added or converted here restates every grant's grammar digest in a commit a reviewer reads",
  },
  {
    segment: "engines[].statementLanguageData",
    reason:
      "pinned by the language digest, languageSha256: a member added or converted here restates every grant's language digest in a commit a reviewer reads",
  },
  {
    segment: "engines[].editor.language.consoleData",
    reason:
      "pinned by the language digest with the statement language data: a member added or converted here restates every grant's language digest in a commit a reviewer reads",
  },
];

/** A GitHub issue reference in a `SECOND_CONSUMER_PENDING` reason: `#` and a number, not followed by a word character. */
const ISSUE_REFERENCE = /#[1-9]\d*(?!\w)/;

/** The extensions of test code. */
const TEST_CODE_FILE = /\.(ts|tsx|js|mjs|cjs)$/;

/** Where this repository's tests live: the SDK's, each provider package's and the repository guards'. */
const TEST_ROOTS = [/^sdk\/tests\//, /^providers\/[^/]+\/tests\//, /^scripts\/tests\//];

/** A test file of libredb-studio, where the readers of most members live: under its `tests/`. */
const STUDIO_TEST_FILE = /^tests\/(?:[^/]+\/)*[^/]+\.test\.(ts|tsx)$/;

/** The quotes a test title is held between. */
const QUOTES = ['"', "'", "`"] as const;

/** A `$ref` of the form `#/$defs/<name>`, the one form the walk follows. */
const DEFINITION_REFERENCE = /^#\/\$defs\/([^/]+)$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * What is wrong with a probe, or null. A probe in this repository is test code under `TEST_ROOTS` that the tree holds
 * with `test` as a whole quoted literal (`"title"`, `'title'` or a backtick pair). A probe in libredb-studio is a test
 * file under its `tests/` with a title, held by form only, since this tree cannot read it. The answer names the file or
 * the title, for its caller to lead.
 */
function probeProblem(probe: { readonly file: string; readonly test: string }, files: ReadonlySet<string>, tree: Tree) {
  const { file, test } = probe;
  if (test.trim() === "") return `${JSON.stringify(file)} with no test title`;
  if (STUDIO_TEST_FILE.test(file)) return null;
  if (!TEST_CODE_FILE.test(file) || !TEST_ROOTS.some((root) => root.test(file))) {
    return `${JSON.stringify(file)}, which is neither test code of this repository nor a test file under libredb-studio's tests/`;
  }
  if (!files.has(file)) return `${file}, which the tree does not hold`;
  const text = tree.read(file);
  if (!QUOTES.some((quote) => text.includes(`${quote}${test}${quote}`))) {
    return `the test "${test}", which ${file} holds as no whole quoted literal`;
  }
  return null;
}

type MemberStep = { readonly property: string } | "[]" | "{}";

/** A member's name: its property names joined by `.`, with `[]` and `{}` appended to the step before them. */
function memberName(steps: readonly MemberStep[]): string {
  let name = "";
  for (const step of steps) {
    if (step === "[]" || step === "{}") name += step;
    else name += name === "" ? step.property : `.${step.property}`;
  }
  return name;
}

/** The applicator keywords the contract member walk does not read; a node holding one is refused by name. */
const UNREAD_KEYWORDS = [
  "allOf",
  "not",
  "if",
  "then",
  "else",
  "dependentSchemas",
  "prefixItems",
  "contains",
  "patternProperties",
  "propertyNames",
  "unevaluatedItems",
  "unevaluatedProperties",
  "additionalItems",
  "$dynamicRef",
] as const;

/** The root of the engine members the walk counts: an engine of the manifest's `engines`. */
const ENGINE_MEMBER_ROOT = "engines[]";

/** Where the walk reads the connection field names, the string enum of an engine's `connection.fields` items. */
const FIELD_NAME_PATH = "engines[].connection.fields[]";

/** The prefix of a field name member's name; the name follows it. */
const FIELD_NAME_MEMBER = "engines[].connection.fields=";

/**
 * The reference of the `oneOf` or `anyOf` branch that holds a field an engine declares for itself, a free name of a
 * pattern: such a name is the engine's own, no member of the contract, so the walk follows every other branch of that
 * node and never this one (`declaredNameBranches`).
 */
const DECLARED_FIELD_NAME_REFERENCE = "#/$defs/declaredFieldName";

/**
 * The branches the walk follows of `node`'s `oneOf` or `anyOf` (`keyword`) where one of them references
 * `DECLARED_FIELD_NAME_REFERENCE`: every branch but that one, since a name an engine declares for itself is no contract
 * member, so such a node holds no branch form, wherever it stands (the connection's fields and the field of each dialog
 * list alike); undefined where no branch references it. Refused by name, `at` the node's path, where a branch is not a
 * reference alone, since a branch form beside the declared name would go uncounted.
 */
function declaredNameBranches(
  node: Record<string, unknown>,
  keyword: "oneOf" | "anyOf",
  at: string,
): readonly unknown[] | undefined {
  const branches = node[keyword];
  if (!Array.isArray(branches)) return undefined;
  const declares = (branch: unknown) => isObject(branch) && branch.$ref === DECLARED_FIELD_NAME_REFERENCE;
  if (!branches.some(declares)) return undefined;
  const referencesAlone = branches.every(
    (branch) => isObject(branch) && Object.keys(branch).length === 1 && typeof branch.$ref === "string",
  );
  if (!referencesAlone) {
    refuseWalk(
      `holds a ${keyword} at ${at} with a branch beside ${DECLARED_FIELD_NAME_REFERENCE} that is not a reference alone, so a branch form there would go uncounted`,
    );
  }
  return branches.filter((branch) => !declares(branch));
}

/** Refuses the contract member walk by name. */
function refuseWalk(problem: string): never {
  throw new Error(`${SCHEMA_FILE}: the contract member walk ${problem}`);
}

/** The annotation keywords a branch may hold beside `$ref` or `type: "null"` and still be a plain reference or null. */
const ANNOTATION_KEYWORDS = ["description", "title", "$comment"];

/** A step of a JSON Pointer into the schema, escaped as RFC 6901 escapes it (`~` as `~0`, `/` as `~1`). */
function pointerStep(name: string): string {
  return name.replaceAll("~", "~0").replaceAll("/", "~1");
}

/** Whether `branch` is exactly the null type, perhaps annotated: a branch that states nothing, since null states nothing. */
function isNullBranch(branch: unknown): boolean {
  return (
    isObject(branch) &&
    branch.type === "null" &&
    Object.keys(branch).every((key) => key === "type" || ANNOTATION_KEYWORDS.includes(key))
  );
}

/** A branch form: one branch of a `oneOf` or `anyOf`, named `<path>|<discriminator>`, and its JSON Pointer. */
interface BranchForm {
  readonly name: string;
  readonly pointer: string;
}

/**
 * A `oneOf` or `anyOf` node the walk reaches, at most one at each instance path: its keyword, its JSON Pointer, the
 * steps of its path, and its branch forms (none for a node of one form and null, which is the member at its path).
 */
interface BranchNode {
  readonly keyword: "oneOf" | "anyOf";
  readonly pointer: string;
  readonly steps: readonly MemberStep[];
  readonly branches: readonly BranchForm[];
}

/**
 * A member at a property path: its steps, the JSON Pointer of every property schema the walk reaches at its path (and
 * of its `oneOf` or `anyOf` node when it is nullable), whether some node leaves it out of its `required`, and whether
 * it is a nullable member (a node of exactly one form and null).
 */
interface PathMember {
  readonly steps: readonly MemberStep[];
  readonly pointers: readonly string[];
  readonly optional: boolean;
  readonly nullable: boolean;
}

/**
 * The manifest schema's contract members: each property and nullable member, by name, the connection field names,
 * and each `oneOf` or `anyOf` node holding branch forms, by its path.
 */
interface ContractMembers {
  readonly pathMembers: ReadonlyMap<string, PathMember>;
  readonly fieldNames: readonly string[];
  readonly branchNodes: ReadonlyMap<string, BranchNode>;
}

/**
 * The discriminator of a branch form: the `const` of its `properties.kind`, read on the branch and then on each
 * definition its `$ref` chain reaches; else the definition its own `$ref` names; else `#<index>`. A chain that comes
 * back to a definition stops there, since the walk refuses that recursion by name.
 */
function branchDiscriminator(branch: unknown, index: number, definitions: Record<string, unknown>): string {
  const seen = new Set<string>();
  for (let node = branch; isObject(node);) {
    const kind = isObject(node.properties) && isObject(node.properties.kind) ? node.properties.kind.const : undefined;
    if (typeof kind === "string") return kind;
    const reference = typeof node.$ref === "string" ? DEFINITION_REFERENCE.exec(node.$ref)?.[1] : undefined;
    if (reference === undefined || seen.has(reference)) break;
    seen.add(reference);
    node = definitions[reference];
  }
  const own =
    isObject(branch) && typeof branch.$ref === "string" ? DEFINITION_REFERENCE.exec(branch.$ref)?.[1] : undefined;
  return own !== undefined && Object.hasOwn(definitions, own) ? own : `#${index}`;
}

/**
 * The contract members of the manifest schema, walked from the root through `$ref`, `properties`, `items`, `oneOf`,
 * `anyOf` and a schema-valued `additionalProperties`. Every property is recorded with the JSON Pointer of each schema
 * the walk reaches at its path, optional when some node leaves it out of its `required` and required otherwise (its
 * none value, if any, read by `noneValue`), and the string enums the walk reaches at `FIELD_NAME_PATH` hold the field
 * names, every name of each.
 * A `oneOf` or `anyOf` node elsewhere holds branch forms: each branch but a null one is a member named
 * `<path>|<discriminator>` (`branchDiscriminator`). A node of exactly one form and null is instead the nullable member
 * at its path, counted once with the property member of that path, and a node one of whose branches references
 * `DECLARED_FIELD_NAME_REFERENCE` only admits an engine's own name beside a core one, so it holds no branch form and
 * the walk follows its other branches only (`declaredNameBranches`), wherever it stands: at `FIELD_NAME_PATH` and at
 * the field of each dialog list alike. The branches at `FIELD_NAME_PATH` are read for field names only, and the names
 * an engine declares for itself are no contract member, so the walk counts none of them.
 * Refused by name, so a schema the walk cannot read never counts as fewer members: a recursive definition, a reference
 * not of the form `#/$defs/<name>` or naming no member, a keyword of `UNREAD_KEYWORDS`, two branches of one node with
 * one name or two branching nodes at one path (a stated value could not be told apart), a declared name branch beside
 * a branch that is not a reference alone, a walk that never reaches
 * `ENGINE_MEMBER_ROOT` or `FIELD_NAME_PATH` (a schema change that moves either updates the walk in the same pull
 * request), and a node at `FIELD_NAME_PATH` that holds no string enum and no `$ref`, `oneOf` or `anyOf` the walk
 * follows to nodes that do, so a branch with a free string name is refused even beside a branch holding an enum, but
 * for the declared name branch.
 */
function contractMembers(schema: Record<string, unknown>): ContractMembers {
  const definitions = isObject(schema.$defs) ? schema.$defs : {};
  const pathMembers = new Map<string, PathMember>();
  const addMember = (
    steps: readonly MemberStep[],
    pointer: string,
    reading: { readonly optional: boolean; readonly nullable: boolean },
  ): void => {
    const name = memberName(steps);
    const earlier = pathMembers.get(name);
    const pointers = earlier?.pointers ?? [];
    pathMembers.set(name, {
      steps,
      pointers: pointers.includes(pointer) ? pointers : [...pointers, pointer],
      optional: (earlier?.optional ?? false) || reading.optional,
      nullable: (earlier?.nullable ?? false) || reading.nullable,
    });
  };
  const branchNodes = new Map<string, BranchNode>();
  const reached = new Set<string>();
  const fieldNames = new Set<string>();
  const recordBranches = (
    node: Record<string, unknown>,
    keyword: "oneOf" | "anyOf",
    steps: readonly MemberStep[],
    pointer: string,
  ): void => {
    const branches = node[keyword] as unknown[];
    const name = memberName(steps);
    const earlier = branchNodes.get(name);
    if (earlier !== undefined) {
      if (earlier.pointer === pointer && earlier.keyword === keyword) return;
      refuseWalk(
        `reaches two oneOf or anyOf nodes at ${name}, ${earlier.pointer} and ${pointer}, so it cannot tell which one a stated value entered`,
      );
    }
    const forms = branches.flatMap((branch, index) => (isNullBranch(branch) ? [] : [{ branch, index }]));
    if (forms.length === 1 && branches.length === 2) {
      addMember(steps, pointer, { optional: false, nullable: true });
      branchNodes.set(name, { keyword, pointer, steps, branches: [] });
      return;
    }
    const named: BranchForm[] = [];
    for (const { branch, index } of forms) {
      const form = `${name}|${branchDiscriminator(branch, index, definitions)}`;
      if (named.some((other) => other.name === form)) {
        refuseWalk(
          `names two branches of the ${keyword} at ${pointer} ${form}, so it cannot tell their consumers apart`,
        );
      }
      named.push({ name: form, pointer: `${pointer}/${keyword}/${index}` });
    }
    branchNodes.set(name, { keyword, pointer, steps, branches: named });
  };
  const walk = (node: unknown, steps: readonly MemberStep[], pointer: string, onPath: ReadonlySet<string>): void => {
    if (!isObject(node)) return;
    const name = memberName(steps);
    const at = name === "" ? "the root" : name;
    const atFieldNames = name === FIELD_NAME_PATH;
    const declaredOneOf = declaredNameBranches(node, "oneOf", at);
    const declaredAnyOf = declaredNameBranches(node, "anyOf", at);
    const oneOf = declaredOneOf ?? (Array.isArray(node.oneOf) ? node.oneOf : undefined);
    const anyOf = declaredAnyOf ?? (Array.isArray(node.anyOf) ? node.anyOf : undefined);
    for (const keyword of UNREAD_KEYWORDS) {
      if (Object.hasOwn(node, keyword)) refuseWalk(`does not read the keyword ${keyword}, at ${at}`);
    }
    reached.add(name);
    if (atFieldNames) {
      const values = node.enum;
      const follows =
        Object.hasOwn(node, "$ref") ||
        (oneOf !== undefined && oneOf.length > 0) ||
        (anyOf !== undefined && anyOf.length > 0);
      if (Array.isArray(values) && values.length > 0 && values.every((value) => typeof value === "string")) {
        for (const value of values) fieldNames.add(value);
      } else if (Object.hasOwn(node, "enum") || !follows) {
        refuseWalk(`reaches ${FIELD_NAME_PATH} and finds no string enum of field names there`);
      }
    }
    if (Object.hasOwn(node, "$ref")) {
      const reference = node.$ref;
      const definition = typeof reference === "string" ? DEFINITION_REFERENCE.exec(reference)?.[1] : undefined;
      if (definition === undefined) {
        refuseWalk(`holds the reference ${JSON.stringify(reference)} at ${at}, not one of the form #/$defs/<name>`);
      }
      if (!Object.hasOwn(definitions, definition)) {
        refuseWalk(`references #/$defs/${definition} at ${at}, which the schema does not define`);
      }
      if (onPath.has(definition)) {
        refuseWalk(
          `reaches #/$defs/${definition} inside itself at ${at}, and a recursive definition has no finite member list`,
        );
      }
      walk(definitions[definition], steps, `/$defs/${pointerStep(definition)}`, new Set([...onPath, definition]));
    }
    for (const [keyword, followed, declared] of [
      ["oneOf", oneOf, declaredOneOf],
      ["anyOf", anyOf, declaredAnyOf],
    ] as const) {
      if (followed === undefined) continue;
      if (!atFieldNames && declared === undefined) recordBranches(node, keyword, steps, pointer);
      (node[keyword] as unknown[]).forEach((branch: unknown, index: number) => {
        if (followed.includes(branch)) walk(branch, steps, `${pointer}/${keyword}/${index}`, onPath);
      });
    }
    if (isObject(node.items)) walk(node.items, [...steps, "[]"], `${pointer}/items`, onPath);
    if (isObject(node.additionalProperties)) {
      walk(node.additionalProperties, [...steps, "{}"], `${pointer}/additionalProperties`, onPath);
    }
    if (isObject(node.properties)) {
      const required = Array.isArray(node.required) ? node.required : [];
      for (const [property, value] of Object.entries(node.properties)) {
        const member = [...steps, { property }];
        const at = `${pointer}/properties/${pointerStep(property)}`;
        addMember(member, at, { optional: !required.includes(property), nullable: false });
        walk(value, member, at, onPath);
      }
    }
  };
  walk(schema, [], "", new Set());
  if (!reached.has(ENGINE_MEMBER_ROOT)) {
    refuseWalk(
      `does not reach ${ENGINE_MEMBER_ROOT}, the root of the engine members it counts; a manifest schema change that moves it updates the walk in the same pull request`,
    );
  }
  if (!reached.has(FIELD_NAME_PATH)) {
    refuseWalk(
      `does not reach ${FIELD_NAME_PATH}, where it reads the connection field names; a manifest schema change that moves it updates the walk in the same pull request`,
    );
  }
  return { pathMembers, fieldNames: [...fieldNames], branchNodes };
}

/**
 * A validator for a JSON Pointer into the schema, given what the walk reached there (named in a refusal).
 */
type PointerValidator = (pointer: string, reaching: string) => ValidateFunction;

/**
 * The validators of the schema's JSON Pointers: the schema compiled once, on the first pointer asked for, with ajv's
 * JSON Schema 2020-12 entry in strict mode with every error reported, as the SDK's `compileManifestValidator` compiles
 * it, and each pointer compiled once as a reference `<$id>#<pointer>` into it, the form that validator compiles its
 * envelope by (the pointer's steps URI-encoded, as ajv's own `escapeFragment` encodes them). The walk compiles each
 * branch form and each schema at a required member this way. Refused by name: a schema with no string `$id` to
 * compile a pointer under, naming what first needed one, and a schema ajv refuses, with ajv's message.
 */
function pointerValidators(schema: Record<string, unknown>): PointerValidator {
  let ajv: Ajv2020 | undefined;
  const validators = new Map<string, ValidateFunction>();
  return (pointer, reaching) => {
    const known = validators.get(pointer);
    if (known !== undefined) return known;
    if (typeof schema.$id !== "string") {
      refuseWalk(
        `reaches ${reaching} in a schema with no string $id, under which it compiles each branch form and each required member's schema`,
      );
    }
    if (ajv === undefined) {
      ajv = new Ajv2020({ strict: true, allErrors: true });
      try {
        ajv.compile(schema);
      } catch (error) {
        refuseWalk(`cannot compile the schema with ajv: ${(error as Error).message}`);
      }
    }
    const fragment = pointer.split("/").map(encodeURIComponent).join("/");
    const validate = ajv.compile({ $ref: `${schema.$id}#${fragment}` });
    validators.set(pointer, validate);
    return validate;
  };
}

/** Each branch form's validator, by its name (`pointerValidators`). */
function branchValidators(
  validator: PointerValidator,
  nodes: readonly BranchNode[],
): ReadonlyMap<string, ValidateFunction> {
  const validators = new Map<string, ValidateFunction>();
  for (const node of nodes) {
    for (const form of node.branches) {
      validators.set(form.name, validator(form.pointer, `a oneOf or anyOf branch form at ${memberName(node.steps)}`));
    }
  }
  return validators;
}

/**
 * The three values that can say an engine states nothing at a member, by their JSON spelling. `0`, `""` and `{}` are
 * values, never none.
 */
const NONE_VALUES = { null: null, false: false, "[]": [] } as const;
type NoneValue = keyof typeof NONE_VALUES;

/** Whether `found` is the none value `none`, an empty list compared as an empty array. */
function isNone(found: unknown, none: NoneValue): boolean {
  return none === "[]" ? Array.isArray(found) && found.length === 0 : found === NONE_VALUES[none];
}

/**
 * The value that says an engine states nothing at a path member, or undefined when the member is no path member. An
 * optional or nullable member's none value is null (an optional member's none is its absence, and an explicit null
 * states nothing either). A required member's is read from the values among `NONE_VALUES` each schema at its path
 * admits, as the validator answers: null when every schema admits null, whatever else they admit; else the one value
 * every schema admits alone; and no none value when a schema admits two values but null, none at all, or one the
 * others do not, so a required enum, number or name, and a member whose branches disagree, is no path member.
 */
function noneValue(name: string, member: PathMember, validator: PointerValidator): NoneValue | undefined {
  if (member.optional || member.nullable) return "null";
  const candidates = Object.keys(NONE_VALUES) as NoneValue[];
  const admitted = member.pointers.map((pointer) => {
    const validate = validator(pointer, `the required member ${name}`);
    return candidates.filter((none) => validate(structuredClone(NONE_VALUES[none])));
  });
  if (admitted.every((values) => values.includes("null"))) return "null";
  const [first] = admitted[0] ?? [];
  return first !== undefined && admitted.every((values) => values.length === 1 && values[0] === first)
    ? first
    : undefined;
}

/** A file's text read as a JSON object, refused by name when it is not JSON or not an object. */
function readJsonObject(tree: Tree, file: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(tree.read(file));
  } catch (error) {
    throw new Error(`${file} is not JSON: ${(error as Error).message}`, { cause: error });
  }
  if (!isObject(value)) throw new Error(`${file} is not a JSON object`);
  return value;
}

/** A shipped engine as the contract reading reads it: its id, the manifest stating it, and its instance. */
interface ShippedEngine {
  readonly id: string;
  readonly source: string;
  readonly instance: Readonly<Record<string, unknown>>;
}

/** A provider package's manifest, read for the engines it serves and its package-level members. */
interface ShippedPackage {
  /** The package's directory name, the `<name>` of `providers/<name>/`. */
  readonly id: string;
  readonly file: string;
  readonly manifest: Readonly<Record<string, unknown>>;
  /** Its manifest's engines, in order, each an object with a string `id`. */
  readonly engines: readonly Readonly<Record<string, unknown> & { readonly id: string }>[];
}

/**
 * Every provider package of the tree (a `providers/<name>/` directory holding a file), its manifest
 * `providers/<name>/libredb-provider.json` read for the engines it serves, sorted by directory name. A provider
 * directory with no manifest, a manifest that is not a JSON object, whose `engines` is not an array or whose engine has
 * no string `id`, and an engine id two manifests state are refused by name, thrown.
 */
function providerPackages(tree: Tree, files: readonly string[]): ShippedPackage[] {
  const fileSet = new Set(files);
  const directories = new Set<string>();
  for (const file of files) {
    const id = PROVIDER_FILE.exec(file)?.[1];
    if (id !== undefined) directories.add(id);
  }
  const stating = new Map<string, string>();
  return [...directories].sort().map((id) => {
    const file = `providers/${id}/libredb-provider.json`;
    if (!fileSet.has(file)) {
      throw new Error(`providers/${id}/ holds no libredb-provider.json, so the engines it serves cannot be read`);
    }
    const manifest = readJsonObject(tree, file);
    if (!Array.isArray(manifest.engines)) throw new Error(`${file}: engines is not an array`);
    const engines = manifest.engines.map((engine: unknown, index) => {
      if (!isObject(engine) || typeof engine.id !== "string") {
        throw new Error(`${file}: engine ${index} is not an object with a string id`);
      }
      const earlier = stating.get(engine.id);
      if (earlier !== undefined) {
        throw new Error(`the engine ${engine.id} is stated twice, by ${earlier} and by ${file}`);
      }
      stating.set(engine.id, file);
      return engine as Readonly<Record<string, unknown> & { readonly id: string }>;
    });
    return { id, file, manifest, engines };
  });
}

/**
 * The shipped engines: every engine of every provider package's manifest, an engine whose `connection.fields` is not
 * an array of strings refused by name.
 */
function shippedEngines(packages: readonly ShippedPackage[]): ShippedEngine[] {
  const engines: ShippedEngine[] = [];
  for (const { file, engines: served } of packages) {
    for (const instance of served) {
      const connection = instance.connection;
      const fields = isObject(connection) ? connection.fields : undefined;
      if (fields !== undefined && !(Array.isArray(fields) && fields.every((field) => typeof field === "string"))) {
        throw new Error(`${file}: the engine ${instance.id} has a connection.fields that is not an array of strings`);
      }
      engines.push({ id: instance.id, source: file, instance });
    }
  }
  return engines;
}

/** Every value at `steps` inside `value`; an absent member yields none. */
function valuesAt(value: unknown, steps: readonly MemberStep[]): unknown[] {
  let values: unknown[] = [value];
  for (const step of steps) {
    const next: unknown[] = [];
    for (const current of values) {
      if (step === "[]") {
        if (Array.isArray(current)) next.push(...current);
      } else if (step === "{}") {
        if (isObject(current)) next.push(...Object.values(current));
      } else if (isObject(current) && Object.hasOwn(current, step.property)) {
        next.push(current[step.property]);
      }
    }
    values = next;
  }
  return values;
}

/** Whether the values one engine or package holds at a member state it: one of them is other than its none value. */
function states(values: readonly unknown[], none: NoneValue): boolean {
  return values.some((found) => !isNone(found, none));
}

/**
 * The contract reading: every contract member's consumers, the stale `SECOND_CONSUMER_PENDING` and `STAMPED_MEMBERS`
 * entries and never-converted segments, and the stamped member guard's refusals.
 */
interface ContractReading {
  /** Each member with one consumer and no pending entry excusing it, to that consumer. */
  readonly singles: Readonly<Record<string, string>>;
  /** Each member a pending entry excuses, to its one consumer. */
  readonly pending: Readonly<Record<string, string>>;
  /** Each branch form member, by name, to its consumers, sorted. */
  readonly branchForms: Readonly<Record<string, readonly string[]>>;
  readonly stale: readonly string[];
  /** The refusal of each stamped member outside the never-converted segments that no `STAMPED_MEMBERS` entry names. */
  readonly stamped: readonly string[];
  /** The members of the `STAMPED_MEMBERS` entries that are `unclassified` and not stale, sorted. */
  readonly unclassifiedStamped: readonly string[];
}

/** A required member with a none value, as the stamped member guard reads it. */
interface RequiredReading {
  readonly none: NoneValue;
  /** The engines or packages holding it at any value at least once. */
  readonly holders: number;
  /** The engines or packages stating it: holding it at least once at a value other than its none value. */
  readonly consumers: number;
}

/** Whether `member` is `segment` or lies under it: `<segment>.`, `<segment>[]` or `<segment>{}` and more. */
function underSegment(member: string, segment: string): boolean {
  return member === segment || [".", "[]", "{}"].some((step) => member.startsWith(`${segment}${step}`));
}

/**
 * The stamped member guard over the required members' readings: the refusal of each stamped member (a required member
 * with a none value and more holders than consumers, however many consumers) outside the never-converted segments
 * that no entry names; the stale entries and segments; and the unclassified entries' members.
 */
function stampedReading(
  required: ReadonlyMap<string, RequiredReading>,
  reached: ReadonlySet<string>,
  entries: readonly StampedMember[],
  segments: readonly NeverConvertedSegment[],
  files: ReadonlySet<string>,
  tree: Tree,
): { stale: string[]; stamped: string[]; unclassified: string[] } {
  const stale: string[] = [];
  for (const { segment } of segments) {
    if (!reached.has(segment)) {
      stale.push(`NEVER_CONVERTED_SEGMENTS: ${segment} is no member the contract member walk reaches`);
    }
  }
  const segmentOf = (member: string) => segments.find(({ segment }) => underSegment(member, segment))?.segment;
  const listed = new Set<string>();
  const unclassified: string[] = [];
  for (const entry of entries) {
    const problems: string[] = [];
    if (listed.has(entry.member)) problems.push("is listed twice");
    listed.add(entry.member);
    const reading = required.get(entry.member);
    if (reading === undefined) problems.push("is no required member with a none value");
    const segment = segmentOf(entry.member);
    if (segment !== undefined) problems.push(`lies under the never-converted segment ${segment}`);
    if (entry.reason === "") problems.push("has an empty reason");
    if (entry.fails === "unclassified") {
      if (entry.probe !== undefined) {
        problems.push("is unclassified and names a probe, which only a classified entry has");
      }
    } else if (entry.probe === undefined) {
      problems.push("is classified and names no probe");
    } else {
      const problem = probeProblem(entry.probe, files, tree);
      if (problem !== null) problems.push(`names the probe ${problem}`);
    }
    for (const problem of problems) stale.push(`STAMPED_MEMBERS: ${entry.member} ${problem}`);
    if (problems.length === 0 && entry.fails === "unclassified") unclassified.push(entry.member);
  }
  const stamped: string[] = [];
  for (const name of [...required.keys()].sort()) {
    const { none, holders, consumers } = required.get(name) as RequiredReading;
    if (holders <= consumers || listed.has(name) || segmentOf(name) !== undefined) continue;
    stamped.push(
      `STAMPED_MEMBERS: ${name} is a required member ${holders - consumers} shipped engines or packages hold only at its none value ${none}, and ${consumers} state it; no entry names it: make it optional under the rule in $defs/engineDeclaration's description, or name it in STAMPED_MEMBERS with the rule test it fails and its probe`,
    );
  }
  return { stale, stamped, unclassified: unclassified.sort() };
}

/** Whether a member's steps are under `engines[]`, so its consumers are engines rather than packages. */
function engineLevel(steps: readonly MemberStep[]): boolean {
  const [first, second] = steps;
  return typeof first === "object" && first.property === "engines" && second === "[]";
}

/**
 * Each branch form's consumers: the engines (a node under `engines[]`) or the packages (any other) holding at its path
 * a value other than null that its validator accepts. A value no branch of its node accepts, or that two or more
 * branches of a `oneOf` accept, is refused by name, so a declaration or manifest the schema does not admit never counts
 * as fewer members; an `anyOf` counts a value for each branch accepting it.
 */
function branchConsumers(
  nodes: readonly BranchNode[],
  validators: ReadonlyMap<string, ValidateFunction>,
  engines: readonly ShippedEngine[],
  packages: readonly ShippedPackage[],
): Map<string, string[]> {
  const consumers = new Map<string, string[]>();
  for (const node of nodes) {
    if (node.branches.length === 0) continue;
    for (const form of node.branches) consumers.set(form.name, []);
    const path = memberName(node.steps);
    const holders = engineLevel(node.steps)
      ? engines.map(({ id, source, instance }) => ({
          id,
          who: `${source}: the engine ${id}`,
          values: valuesAt(instance, node.steps.slice(2)),
        }))
      : packages.map(({ id, manifest }) => ({
          id,
          who: `providers/${id}/libredb-provider.json: the package ${id}`,
          values: valuesAt(manifest, node.steps),
        }));
    for (const { id, who, values } of holders) {
      for (const value of values) {
        if (value === null) continue;
        const accepting = node.branches.filter((form) => (validators.get(form.name) as ValidateFunction)(value));
        if (accepting.length === 0) {
          throw new Error(
            `${who} states ${path} with a value no branch of the ${node.keyword} at ${node.pointer} accepts`,
          );
        }
        if (node.keyword === "oneOf" && accepting.length > 1) {
          throw new Error(
            `${who} states ${path} with a value ${accepting.length} branches of the oneOf at ${node.pointer} accept, where a oneOf admits exactly one`,
          );
        }
        for (const form of accepting) {
          const list = consumers.get(form.name) as string[];
          if (!list.includes(id)) list.push(id);
        }
      }
    }
  }
  return consumers;
}

/**
 * Reads the contract members of a tree holding the manifest schema: each connection field name with the engines whose
 * `connection.fields` hold it, each optional or nullable member and each required member with a none value
 * (`noneValue`) with the engines stating it (a member under `engines[].`) or the packages stating it (any other), and
 * each branch form with its consumers (`branchConsumers`).
 * A member with one consumer is single, unless a pending entry excuses it.
 */
function readContract(
  tree: Tree,
  packages: readonly ShippedPackage[],
  lists: ContractLists,
  files: ReadonlySet<string>,
): ContractReading {
  const pendingEntries = lists.secondConsumerPending;
  const schema = readJsonObject(tree, SCHEMA_FILE);
  const members = contractMembers(schema);
  const engines = shippedEngines(packages);
  const consumers = new Map<string, string[]>();
  for (const name of members.fieldNames) {
    const stating = engines.filter(({ instance }) => {
      const connection = instance.connection;
      return isObject(connection) && Array.isArray(connection.fields) && connection.fields.includes(name);
    });
    consumers.set(
      `${FIELD_NAME_MEMBER}${name}`,
      stating.map(({ id }) => id),
    );
  }
  const validator = pointerValidators(schema);
  const nodes = [...members.branchNodes.values()];
  const forms = branchConsumers(nodes, branchValidators(validator, nodes), engines, packages);
  const required = new Map<string, RequiredReading>();
  for (const [name, member] of members.pathMembers) {
    const none = noneValue(name, member, validator);
    if (none === undefined) continue;
    const { steps } = member;
    const holders = engineLevel(steps)
      ? engines.map(({ id, instance }) => ({ id, values: valuesAt(instance, steps.slice(2)) }))
      : packages.map(({ id, manifest }) => ({ id, values: valuesAt(manifest, steps) }));
    const holding = holders.filter(({ values }) => values.length > 0);
    const stating = holding.filter(({ values }) => states(values, none)).map(({ id }) => id);
    consumers.set(name, stating);
    if (!member.optional) required.set(name, { none, holders: holding.length, consumers: stating.length });
  }
  for (const [name, stating] of forms) consumers.set(name, stating);

  const stale: string[] = [];
  const pending: Record<string, string> = {};
  const listed = new Set<string>();
  for (const entry of pendingEntries) {
    const problems: string[] = [];
    if (listed.has(entry.member)) problems.push("is listed twice");
    listed.add(entry.member);
    const stating = consumers.get(entry.member) ?? [];
    if (stating.length !== 1) problems.push(`is stated by ${stating.length} shipped engines or packages, not one`);
    if (entry.engines.length === 0) problems.push("names no engine");
    for (const id of entry.engines) {
      const engine = engines.find((candidate) => candidate.id === id);
      if (engine === undefined) problems.push(`names ${id}, which is no shipped engine`);
      else if (stating.includes(id)) {
        problems.push(
          `names ${id}, which a provider package serves and which states it, so it is no second consumer to wait for`,
        );
      } else if (!ISSUE_REFERENCE.test(entry.reason)) {
        problems.push(
          `names ${id}, which a provider package serves and which does not state it, and its reason cites no issue as #<number> for ${id}'s statement of it`,
        );
      }
    }
    for (const problem of problems) stale.push(`SECOND_CONSUMER_PENDING: ${entry.member} ${problem}`);
    if (problems.length === 0) pending[entry.member] = stating[0] as string;
  }
  const singles: Record<string, string> = {};
  for (const name of [...consumers.keys()].sort()) {
    const stating = consumers.get(name) as string[];
    if (stating.length === 1 && !Object.hasOwn(pending, name)) singles[name] = stating[0] as string;
  }
  const branchForms: Record<string, readonly string[]> = {};
  for (const name of [...forms.keys()].sort()) branchForms[name] = [...(forms.get(name) as string[])].sort();
  const guard = stampedReading(
    required,
    new Set(members.pathMembers.keys()),
    lists.stampedMembers,
    lists.neverConvertedSegments,
    files,
    tree,
  );
  stale.push(...guard.stale);
  return { singles, pending, branchForms, stale, stamped: guard.stamped, unclassifiedStamped: guard.unclassified };
}

/**
 * The members the one engine of the SDK's smallest manifest (`SMALLEST_MANIFEST_FILE`) states, sorted and each once:
 * each own key of an object, nested members included, and each member of every item of a list under `<name>[]`, named
 * as the contract member walk names them below `engines[]`. None when the tree does not hold the file; a file that is
 * not a JSON object, whose `engines` is not an array, that states no engine or several, or whose engine is not an
 * object is refused by name.
 */
function smallestEngineMemberNames(tree: Tree, files: ReadonlySet<string>): string[] {
  if (!files.has(SMALLEST_MANIFEST_FILE)) return [];
  const { engines } = readJsonObject(tree, SMALLEST_MANIFEST_FILE);
  if (!Array.isArray(engines)) throw new Error(`${SMALLEST_MANIFEST_FILE}: engines is not an array`);
  if (engines.length !== 1) {
    throw new Error(
      `${SMALLEST_MANIFEST_FILE} states ${engines.length} engines, not one, so the smallest engine's members cannot be counted`,
    );
  }
  const [engine] = engines;
  if (!isObject(engine)) throw new Error(`${SMALLEST_MANIFEST_FILE}: its engine is not an object`);
  const names = new Set<string>();
  const visit = (value: unknown, name: string) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, `${name}[]`);
    } else if (isObject(value)) {
      for (const [key, member] of Object.entries(value)) {
        names.add(`${name}.${key}`);
        visit(member, `${name}.${key}`);
      }
    }
  };
  visit(engine, ENGINE_MEMBER_ROOT);
  return [...names].sort();
}

/** Measures a tree: every gate counter with what stands behind it, and the stale entries of the reviewed lists. */
export function measure(tree: Tree, lists: ContractLists): Measurement {
  const files = [...new Set(tree.files)].sort();
  const fileSet = new Set(files);
  const packages = providerPackages(tree, files);
  const contract = fileSet.has(SCHEMA_FILE)
    ? readContract(tree, packages, lists, fileSet)
    : { singles: {}, pending: {}, branchForms: {}, stale: [], stamped: [], unclassifiedStamped: [] };
  const smallestNames = smallestEngineMemberNames(tree, fileSet);
  return {
    baseline: {
      counters: {
        "contract.singleConsumerMembers": Object.keys(contract.singles).length,
        "contract.unclassifiedStampedMembers": contract.unclassifiedStamped.length,
        "contract.smallestEngineMembers": smallestNames.length,
      },
      singleConsumers: contract.singles,
      names: {
        "contract.unclassifiedStampedMemberNames": [...contract.unclassifiedStamped],
        "contract.smallestEngineMemberNames": smallestNames,
      },
    },
    raw: Object.keys(contract.singles).length + Object.keys(contract.pending).length,
    stale: contract.stale,
    stamped: contract.stamped,
    pendingConsumers: contract.pending,
    branchForms: contract.branchForms,
  };
}

/** A difference between the committed baseline and a measurement. */
export interface Finding {
  /** `worse` is refused, and `--write` refuses it too; `better` is an improvement `--write` takes in. */
  readonly kind: "worse" | "better";
  readonly message: string;
}

/** The finding of one gate counter's move, or null when it did not move. */
function counterFinding(baseline: Baseline, current: Baseline, name: GateCounter): Finding | null {
  const before = baseline.counters[name];
  const now = current.counters[name];
  if (before === now) return null;
  if (now < before) {
    return {
      kind: "better",
      message: `${name}: baseline ${before}, now ${now}, an improvement; ${REGENERATE_SENTENCE}`,
    };
  }
  return { kind: "worse", message: `${name}: baseline ${before}, now ${now}; it may only fall` };
}

/** The findings of a list of names: a new name is worse, a gone name an improvement to take in. */
function listFindings(
  before: readonly string[],
  now: readonly string[],
  list: string,
  added: string,
  gone: string,
): Finding[] {
  const findings: Finding[] = [];
  for (const name of now) {
    if (!before.includes(name)) findings.push({ kind: "worse", message: `${list}: ${name} ${added}` });
  }
  for (const name of before) {
    if (!now.includes(name))
      findings.push({ kind: "better", message: `${list}: ${name} ${gone}; ${REGENERATE_SENTENCE}` });
  }
  return findings;
}

/**
 * Every difference between the committed baseline and a measurement, gate counters first: a counter that rose, a
 * member the baseline does not hold, and a single-consumer member whose one consumer changed are worse; a counter that
 * fell and a member that is gone are improvements to take in.
 */
export function compareWithBaseline(baseline: Baseline, current: Baseline): Finding[] {
  const findings: Finding[] = [];
  for (const name of GATE_COUNTERS) {
    const finding = counterFinding(baseline, current, name);
    if (finding !== null) findings.push(finding);
  }
  findings.push(
    ...listFindings(
      Object.keys(baseline.singleConsumers),
      Object.keys(current.singleConsumers),
      SINGLE_TABLE,
      "is a contract member only one shipped engine or package states, and the baseline does not list it",
      "is no longer a single-consumer member",
    ),
  );
  for (const [member, consumer] of Object.entries(current.singleConsumers)) {
    const before = baseline.singleConsumers[member];
    if (before !== undefined && before !== consumer) {
      findings.push({
        kind: "worse",
        message: `${SINGLE_TABLE}: ${member} is stated only by ${consumer} now, and the baseline lists ${before} as its one consumer`,
      });
    }
  }
  findings.push(
    ...listFindings(
      baseline.names["contract.unclassifiedStampedMemberNames"],
      current.names["contract.unclassifiedStampedMemberNames"],
      "contract.unclassifiedStampedMemberNames",
      "is an unclassified STAMPED_MEMBERS entry, and the baseline does not list it",
      "is no longer an unclassified stamped member",
    ),
    ...listFindings(
      baseline.names["contract.smallestEngineMemberNames"],
      current.names["contract.smallestEngineMemberNames"],
      "contract.smallestEngineMemberNames",
      "is a member the SDK's smallest manifest states, and the baseline does not list it",
      "is no longer a member the SDK's smallest manifest states",
    ),
  );
  return findings;
}

/** The baseline file's text: a header, every gate counter, the table and the name lists, and a final newline. */
export function renderBaseline(baseline: Baseline): string {
  const counters = Object.fromEntries(GATE_COUNTERS.map((name) => [name, baseline.counters[name]]));
  const table = Object.fromEntries(
    Object.keys(baseline.singleConsumers)
      .sort()
      .map((member) => [member, baseline.singleConsumers[member]]),
  );
  const names = Object.fromEntries(NAME_LISTS.map((name) => [name, baseline.names[name]]));
  return `${JSON.stringify({ "//": HEADER, counters, [SINGLE_TABLE]: table, names }, null, 2)}\n`;
}

/** Reads the baseline file's text, refusing by name a missing, unknown or malformed counter, table or name list. */
export function parseBaseline(text: string): Baseline {
  const refuse = (problem: string): never => {
    throw new Error(`${BASELINE_FILE}: ${problem}${PARSE_SUFFIX}`);
  };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return refuse(`the file is not JSON: ${(error as Error).message}`);
  }
  if (!isObject(value) || !isObject(value.counters) || !isObject(value[SINGLE_TABLE]) || !isObject(value.names)) {
    return refuse(`the file is not an object with counters, ${SINGLE_TABLE} and names`);
  }
  for (const name of Object.keys(value.counters)) {
    if (!(GATE_COUNTERS as readonly string[]).includes(name)) refuse(`counter ${name} is not a gate counter`);
  }
  const counters = {} as Record<GateCounter, number>;
  for (const name of GATE_COUNTERS) {
    const count = value.counters[name];
    if (count === undefined) refuse(`counter ${name} is missing`);
    if (!Number.isInteger(count) || (count as number) < 0) refuse(`counter ${name} is not a non-negative integer`);
    counters[name] = count as number;
  }
  const table = value[SINGLE_TABLE];
  for (const [member, consumer] of Object.entries(table)) {
    if (typeof consumer !== "string") refuse(`${SINGLE_TABLE}: ${member} does not name its consumer as a string`);
  }
  for (const name of Object.keys(value.names)) {
    if (!(NAME_LISTS as readonly string[]).includes(name)) refuse(`name list ${name} is not a baseline name list`);
  }
  const names = {} as Record<NameList, readonly string[]>;
  for (const name of NAME_LISTS) {
    const list = value.names[name];
    if (list === undefined) refuse(`name list ${name} is missing`);
    if (!Array.isArray(list) || !list.every((member) => typeof member === "string")) {
      refuse(`name list ${name} is not a list of strings`);
    }
    names[name] = list as string[];
  }
  return { counters, singleConsumers: table as Record<string, string>, names };
}

/** What the command line touches, so a test drives it in process. */
export interface Io {
  readonly list: () => readonly string[];
  readonly read: (file: string) => string;
  /** The committed baseline's text, or null when there is no file. */
  readonly readBaseline: () => string | null;
  readonly writeBaseline: (text: string) => void;
  readonly log: (line: string) => void;
  readonly error: (line: string) => void;
}

/** The repository at `root`, listed through git, with the baseline at `baselineFile`. */
export function realIo(root: string, baselineFile: string): Io {
  return {
    list: () => {
      const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
        cwd: root,
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
      });
      return [...new Set(listed.split("\0"))].filter((file) => file !== "" && existsSync(path.join(root, file))).sort();
    },
    read: (file) => readFileSync(path.join(root, file), "utf8"),
    readBaseline: () => {
      try {
        return readFileSync(baselineFile, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    writeBaseline: (text) => writeFileSync(baselineFile, text),
    log: (line) => console.log(line),
    error: (line) => console.error(line),
  };
}

/** The committed lists, as the command line and the working tree test measure with them. */
export const CONTRACT_LISTS: ContractLists = {
  secondConsumerPending: SECOND_CONSUMER_PENDING,
  stampedMembers: STAMPED_MEMBERS,
  neverConvertedSegments: NEVER_CONVERTED_SEGMENTS,
};

/** The command line; returns the exit code. */
export function main(argv: readonly string[], io: Io, lists: ContractLists = CONTRACT_LISTS): number {
  const write = argv.length === 1 && argv[0] === "--write";
  if (!write && argv.length !== 0) {
    io.error(USAGE);
    return 2;
  }
  const measured = measure({ files: io.list(), read: io.read }, lists);
  if (!write) {
    for (const name of GATE_COUNTERS) io.log(`gate ${name} ${measured.baseline.counters[name]}`);
    io.log(`report contract.singleConsumerMembers.raw ${measured.raw}`);
    io.log(`report contract.singleConsumerMembers.consumers ${JSON.stringify(measured.baseline.singleConsumers)}`);
    io.log(`report contract.secondConsumerPending.members ${JSON.stringify(measured.pendingConsumers)}`);
    io.log(`report contract.branchForms.consumers ${JSON.stringify(measured.branchForms)}`);
    return 0;
  }
  if (measured.stale.length > 0 || measured.stamped.length > 0) {
    for (const line of measured.stale) io.error(line);
    if (measured.stale.length > 0) io.error("The baseline is not rewritten: remove or correct each stale entry above.");
    for (const line of measured.stamped) io.error(line);
    if (measured.stamped.length > 0) {
      io.error(
        "The baseline is not rewritten: make each stamped member above optional under the rule, or name it in STAMPED_MEMBERS.",
      );
    }
    return 1;
  }
  const committed = io.readBaseline();
  if (committed !== null) {
    const worse = compareWithBaseline(parseBaseline(committed), measured.baseline).filter(
      (finding) => finding.kind === "worse",
    );
    if (worse.length > 0) {
      for (const finding of worse) io.error(finding.message);
      io.error("The baseline is not rewritten: --write never raises a counter.");
      return 1;
    }
  }
  io.writeBaseline(renderBaseline(measured.baseline));
  io.log(`Wrote ${BASELINE_FILE}`);
  return 0;
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2), realIo(REPOSITORY_ROOT, path.join(REPOSITORY_ROOT, BASELINE_FILE)));
}
