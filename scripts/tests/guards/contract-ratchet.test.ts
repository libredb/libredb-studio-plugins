/**
 * The contract ratchet (scripts/contract-ratchet.ts): the contract members one shipped engine or package states, the
 * unclassified stamped member entries and the members of the SDK's smallest manifest, each a counter that may only
 * fall, held to the committed baseline scripts/contract-ratchet.baseline.json; and the stamped member rule, under which
 * a required member any shipped engine holds only at its none value is refused unless a `STAMPED_MEMBERS` entry names
 * it.
 *
 * The ratchet is a pure function over a file list and a reader, so most cases plant a small tree in memory: a planted
 * manifest schema and planted provider manifests. The last block measures the working tree. Ported from the contract
 * cases of libredb-studio's tests/unit/isolation-ratchet.test.ts at 5422b92b1, with every legacy engine declaration
 * there planted here as a provider package serving one engine.
 */
import { describe, expect, test } from "bun:test";
import path from "node:path";
import {
  BASELINE_FILE,
  type Baseline,
  CONTRACT_LISTS,
  compareWithBaseline,
  type Io,
  main,
  type Measurement,
  measure,
  type NeverConvertedSegment,
  parseBaseline,
  REGENERATE_SENTENCE,
  realIo,
  renderBaseline,
  SCHEMA_FILE,
  SMALLEST_MANIFEST_FILE,
  STAMPED_MEMBERS,
  type SecondConsumerPending,
  type StampedMember,
} from "../../contract-ratchet";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

type Files = Record<string, string>;

interface Lists {
  readonly secondConsumerPending?: readonly SecondConsumerPending[];
  readonly stampedMembers?: readonly StampedMember[];
  readonly neverConvertedSegments?: readonly NeverConvertedSegment[];
}

function tree(files: Files) {
  return {
    files: Object.keys(files),
    read: (file: string) => {
      const text = files[file];
      if (text === undefined) throw new Error(`fixture has no file ${file}`);
      return text;
    },
  };
}

function measureFiles(files: Files, lists: Lists = {}): Measurement {
  return measure(tree(files), {
    secondConsumerPending: lists.secondConsumerPending ?? [],
    stampedMembers: lists.stampedMembers ?? [],
    neverConvertedSegments: lists.neverConvertedSegments ?? [],
  });
}

/**
 * The planted manifest schema: an engine declaration with `connection.fields` (each a name of a closed vocabulary), an
 * optional `objects.keyScan`, optional `grants` with optional `reasons`, and a required `statementLanguageData` that
 * admits only null; at the root, an optional `calls.sessions`. Its `$id` is what the walk compiles a branch form and
 * each schema at a required member under. Its `engines` refuses an empty list by `minItems: 1`, as the real schema's
 * does, since a required list admitting an empty one is itself a counted member.
 */
const CONTRACT_SCHEMA = {
  $id: "urn:test:provider-manifest",
  type: "object",
  properties: {
    engines: { type: "array", items: { $ref: "#/$defs/engineDeclaration" }, minItems: 1 },
    calls: { type: "object", properties: { sessions: { type: "boolean" } } },
  },
  required: ["engines"],
  $defs: {
    engineDeclaration: {
      type: "object",
      properties: {
        id: { type: "string" },
        connection: {
          type: "object",
          properties: { fields: { type: "array", items: { $ref: "#/$defs/fieldName" } } },
          required: ["fields"],
        },
        objects: { type: "object", properties: { keyScan: { type: "string" } } },
        grants: { $ref: "#/$defs/engineGrant" },
        statementLanguageData: { type: "null" },
      },
      required: ["id", "connection", "statementLanguageData"],
    },
    fieldName: { type: "string", enum: ["host", "region", "zone"] },
    engineGrant: {
      type: "object",
      properties: {
        grants: { type: "object" },
        reasons: { type: "object", properties: { x: { type: "string" }, y: { type: "string" } } },
      },
      required: ["grants"],
    },
  },
};

const SINGLE = "contract.singleConsumerMembers";
const SINGLE_TABLE = "contract.singleConsumerMemberTable";
const REGENERATE = REGENERATE_SENTENCE;

/** An engine of a provider manifest: its connection fields and any other member, `objects` stated empty by default. */
function engine(id: string, fields: readonly string[], members: Record<string, unknown> = {}) {
  return { id, connection: { fields }, objects: {}, ...members };
}

/** The provider package `id`'s manifest, serving `engines` and holding `members` at its root. */
function manifest(id: string, engines: readonly unknown[], members: Record<string, unknown> = {}): Files {
  return { [`providers/${id}/libredb-provider.json`]: `${JSON.stringify({ engines, ...members })}\n` };
}

/** A provider package `id` serving the one engine `id`. */
function provider(id: string, fields: readonly string[], members: Record<string, unknown> = {}): Files {
  return manifest(id, [engine(id, fields, members)]);
}

/** A tree for the contract reading: `schema` and `extra`. */
function contractTree(extra: Files, schema: unknown = CONTRACT_SCHEMA): Files {
  return { [SCHEMA_FILE]: `${JSON.stringify(schema, null, 2)}\n`, ...extra };
}

function measureContract(extra: Files, pending: readonly SecondConsumerPending[] = []): Measurement {
  return measureFiles(contractTree(extra), { secondConsumerPending: pending });
}

const measureSchema = (extra: Files, schema: unknown, pending: readonly SecondConsumerPending[] = []) =>
  measureFiles(contractTree(extra, schema), { secondConsumerPending: pending });

/** The message measure refuses the contract tree of `extra` (and `schema`) with. */
function contractRefusal(extra: Files, schema: unknown = CONTRACT_SCHEMA): string {
  try {
    measureFiles(contractTree(extra, schema));
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("measure accepted the contract tree");
}

/**
 * The planted schema with `properties` added to the engine declaration, `required` added to its required members, and
 * `definitions` added to its `$defs`: `fn` names a function, `form` is a form of its own, neither with a `kind`.
 */
const withEngineMembers = (
  properties: Record<string, unknown>,
  required: readonly string[] = [],
  definitions: Record<string, unknown> = {},
) => ({
  ...CONTRACT_SCHEMA,
  $defs: {
    ...CONTRACT_SCHEMA.$defs,
    fn: {
      type: "object",
      properties: { functionName: { type: "string" } },
      required: ["functionName"],
      additionalProperties: false,
    },
    form: {
      type: "object",
      properties: { columns: { type: "integer" } },
      required: ["columns"],
      additionalProperties: false,
    },
    ...definitions,
    engineDeclaration: {
      ...CONTRACT_SCHEMA.$defs.engineDeclaration,
      properties: { ...CONTRACT_SCHEMA.$defs.engineDeclaration.properties, ...properties },
      required: [...CONTRACT_SCHEMA.$defs.engineDeclaration.required, ...required],
    },
  },
});
/** A required `slot` that is a function or a form, the shape of a migration DDL slot. */
const SLOT_SCHEMA = withEngineMembers({ slot: { oneOf: [{ $ref: "#/$defs/fn" }, { $ref: "#/$defs/form" }] } }, [
  "slot",
]);
const FN = { functionName: "writeIt" };
const FORM = { columns: 2 };

describe("single-consumer contract members", () => {
  test("a connection field name or an optional manifest member stated by exactly one shipped engine is a single-consumer member", () => {
    const engines: Files = {
      ...provider("alpha", ["host", "region"], { objects: { keyScan: null } }),
      ...provider("gamma", ["host"]),
      ...provider("beta", ["host", "zone"], { objects: { keyScan: "offered" } }),
    };
    const measured = measureContract(engines);

    // region (alpha), zone (beta) and the key scan beta states; host has three consumers, and a null states nothing.
    expect(measured.baseline.singleConsumers).toEqual({
      "engines[].connection.fields=region": "alpha",
      "engines[].connection.fields=zone": "beta",
      "engines[].objects.keyScan": "beta",
    });
    expect(measured.baseline.counters[SINGLE]).toBe(3);
    expect(measured.pendingConsumers).toEqual({});
    expect(measured.stale).toEqual([]);

    // A refusing value still states the member, and a name two engines state is no single.
    const both = measureContract({
      ...engines,
      ...provider("alpha", ["host", "region", "zone"], { objects: { keyScan: "not-offered" } }),
    });
    expect(both.baseline.singleConsumers).toEqual({ "engines[].connection.fields=region": "alpha" });

    // A tree without the manifest schema reads no contract member.
    expect(measureFiles(engines).baseline.counters[SINGLE]).toBe(0);
  });

  test("an engine-level member both engines of one package state has two consumers", () => {
    const measured = measureContract({
      ...provider("gamma", ["host"]),
      ...manifest("alpha", [engine("alpha", ["host", "zone"]), engine("beta", ["host", "zone"])]),
    });

    expect(measured.baseline.singleConsumers).toEqual({});
  });

  test("a package-level member counts packages", () => {
    const measured = measureContract({
      ...provider("alpha", ["host"], { grants: { grants: {}, reasons: { x: "alpha's note" } } }),
      ...provider("gamma", ["host"], { grants: { grants: {}, reasons: { y: "gamma's note" } } }),
      ...manifest("beta", [engine("beta", ["host"], { grants: { grants: {}, reasons: { x: "beta's note" } } })], {
        calls: {},
      }),
      // One package serving two engines states calls.sessions once.
      ...manifest("delta", [engine("delta", ["host"]), engine("epsilon", ["host"])], { calls: { sessions: true } }),
    });

    expect(measured.baseline.singleConsumers).toEqual({
      "calls.sessions": "delta",
      "engines[].grants.reasons.y": "gamma",
    });
  });

  describe("a SECOND_CONSUMER_PENDING entry", () => {
    const packaged: Files = {
      ...provider("beta", ["host"], { objects: { keyScan: "offered" } }),
      ...provider("delta", ["host"]),
    };
    const cited: SecondConsumerPending = {
      member: "engines[].objects.keyScan",
      engines: ["delta"],
      reason: "delta states its key scan through its own listing call (#3225).",
    };

    test("excuses its member while the named engine does not state it, when its reason cites the engine's issue, and the gate counter does not rise", () => {
      const without = measureContract(packaged);
      expect(without.baseline.counters[SINGLE]).toBe(1);

      for (const reason of [cited.reason, "delta states it (libredb/libredb-studio#3225)."]) {
        const excused = measureContract(packaged, [{ ...cited, reason }]);
        expect(excused.stale).toEqual([]);
        expect(excused.baseline.counters[SINGLE]).toBe(0);
        expect(excused.raw).toBe(1);
        expect(excused.baseline.singleConsumers).toEqual({});
        expect(excused.pendingConsumers).toEqual({ "engines[].objects.keyScan": "beta" });
      }
    });

    test("is stale, excusing nothing, when its reason cites no issue as #<number>", () => {
      for (const reason of ["delta states its key scan through its own listing call.", "see issue 3225", "#", "#x1"]) {
        const measured = measureContract(packaged, [{ ...cited, reason }]);
        expect(measured.stale).toEqual([
          "SECOND_CONSUMER_PENDING: engines[].objects.keyScan names delta, which a provider package serves and which does not state it, and its reason cites no issue as #<number> for delta's statement of it",
        ]);
        expect(measured.pendingConsumers).toEqual({});
        expect(measured.baseline.counters[SINGLE]).toBe(1);
      }
    });

    test("is stale once the named engine states the member", () => {
      const measured = measureContract(
        { ...packaged, ...provider("delta", ["host"], { objects: { keyScan: "offered" } }) },
        [cited],
      );
      expect(measured.stale).toEqual([
        "SECOND_CONSUMER_PENDING: engines[].objects.keyScan is stated by 2 shipped engines or packages, not one",
        "SECOND_CONSUMER_PENDING: engines[].objects.keyScan names delta, which a provider package serves and which states it, so it is no second consumer to wait for",
      ]);
      expect(measured.pendingConsumers).toEqual({});
    });

    test("is stale when it names the member's one consumer, no shipped engine or no engine, names a member that is not single, or is listed twice", () => {
      const entry = (member: string, named: readonly string[]): SecondConsumerPending => ({
        member,
        engines: named,
        reason: "a reviewed claim (#1)",
      });
      expect(measureContract(packaged, [entry("engines[].objects.keyScan", ["beta"])]).stale).toEqual([
        "SECOND_CONSUMER_PENDING: engines[].objects.keyScan names beta, which a provider package serves and which states it, so it is no second consumer to wait for",
      ]);
      expect(measureContract(packaged, [entry("engines[].objects.keyScan", ["omega"])]).stale).toEqual([
        "SECOND_CONSUMER_PENDING: engines[].objects.keyScan names omega, which is no shipped engine",
      ]);
      expect(measureContract(packaged, [entry("engines[].objects.keyScan", [])]).stale).toEqual([
        "SECOND_CONSUMER_PENDING: engines[].objects.keyScan names no engine",
      ]);
      expect(
        measureContract(packaged, [
          entry("engines[].connection.fields=host", ["delta"]),
          entry("engines[].connection.fields=absent", ["delta"]),
        ]).stale,
      ).toEqual([
        "SECOND_CONSUMER_PENDING: engines[].connection.fields=host is stated by 2 shipped engines or packages, not one",
        "SECOND_CONSUMER_PENDING: engines[].connection.fields=host names delta, which a provider package serves and which states it, so it is no second consumer to wait for",
        "SECOND_CONSUMER_PENDING: engines[].connection.fields=absent is stated by 0 shipped engines or packages, not one",
      ]);
      expect(measureContract(packaged, [cited, cited]).stale).toEqual([
        "SECOND_CONSUMER_PENDING: engines[].objects.keyScan is listed twice",
      ]);
      // A tree without the manifest schema reads no pending entry.
      expect(measureFiles(packaged, { secondConsumerPending: [cited, cited] }).stale).toEqual([]);
    });
  });

  test("a provider directory or manifest the contract reading cannot read is refused by name", () => {
    const beta = "providers/beta/libredb-provider.json";
    expect(contractRefusal({ [beta]: "{ not json\n" })).toStartWith(`${beta} is not JSON: `);
    expect(contractRefusal({ [beta]: "[]\n" })).toBe(`${beta} is not a JSON object`);
    expect(contractRefusal({ "providers/beta/src/index.ts": "" })).toBe(
      "providers/beta/ holds no libredb-provider.json, so the engines it serves cannot be read",
    );
    expect(contractRefusal({ [beta]: '{ "engines": {} }\n' })).toBe(`${beta}: engines is not an array`);
    expect(contractRefusal({ [beta]: '{ "engines": [{ "id": 1 }] }\n' })).toBe(
      `${beta}: engine 0 is not an object with a string id`,
    );
    expect(contractRefusal({ ...provider("alpha", ["host"]), ...manifest("beta", [engine("alpha", [])]) })).toBe(
      `the engine alpha is stated twice, by providers/alpha/libredb-provider.json and by ${beta}`,
    );
    expect(contractRefusal(manifest("beta", [{ id: "beta", connection: { fields: "host" } }]))).toBe(
      `${beta}: the engine beta has a connection.fields that is not an array of strings`,
    );
  });

  test("the contract member walk refuses by name a recursive definition, a reference of another form and a keyword it does not read", () => {
    const declarationNode = CONTRACT_SCHEMA.$defs.engineDeclaration;
    const withDeclaration = (properties: Record<string, unknown>) => ({
      ...CONTRACT_SCHEMA,
      $defs: {
        ...CONTRACT_SCHEMA.$defs,
        engineDeclaration: { ...declarationNode, properties: { ...declarationNode.properties, ...properties } },
      },
    });
    const withTree = withDeclaration({ tree: { $ref: "#/$defs/node" } });
    const recursive = {
      ...withTree,
      $defs: { ...withTree.$defs, node: { type: "object", properties: { child: { $ref: "#/$defs/node" } } } },
    };
    expect(contractRefusal({}, recursive)).toBe(
      `${SCHEMA_FILE}: the contract member walk reaches #/$defs/node inside itself at engines[].tree.child, and a recursive definition has no finite member list`,
    );
    expect(contractRefusal({}, withDeclaration({ other: { $ref: "other.json#/x" } }))).toBe(
      `${SCHEMA_FILE}: the contract member walk holds the reference "other.json#/x" at engines[].other, not one of the form #/$defs/<name>`,
    );
    expect(contractRefusal({}, withDeclaration({ other: { $ref: "#/$defs/absent" } }))).toBe(
      `${SCHEMA_FILE}: the contract member walk references #/$defs/absent at engines[].other, which the schema does not define`,
    );
    expect(contractRefusal({}, withDeclaration({ other: { allOf: [{ type: "string" }] } }))).toBe(
      `${SCHEMA_FILE}: the contract member walk does not read the keyword allOf, at engines[].other`,
    );
    const noEnum = { ...CONTRACT_SCHEMA, $defs: { ...CONTRACT_SCHEMA.$defs, fieldName: { type: "string" } } };
    expect(contractRefusal({}, noEnum)).toBe(
      `${SCHEMA_FILE}: the contract member walk reaches engines[].connection.fields[] and finds no string enum of field names there`,
    );
  });

  test("the contract member walk refuses by name a schema that moves engines[] or engines[].connection.fields[], or a oneOf branch there with no string enum, and reads every branch's field names", () => {
    const { connection, ...otherProperties } = CONTRACT_SCHEMA.$defs.engineDeclaration.properties;
    const movedFields = {
      ...CONTRACT_SCHEMA,
      $defs: {
        ...CONTRACT_SCHEMA.$defs,
        engineDeclaration: {
          ...CONTRACT_SCHEMA.$defs.engineDeclaration,
          properties: { ...otherProperties, link: connection },
        },
      },
    };
    expect(contractRefusal({}, movedFields)).toBe(
      `${SCHEMA_FILE}: the contract member walk does not reach engines[].connection.fields[], where it reads the connection field names; a manifest schema change that moves it updates the walk in the same pull request`,
    );
    const { engines, ...otherRoot } = CONTRACT_SCHEMA.properties;
    const movedEngines = {
      ...CONTRACT_SCHEMA,
      properties: { ...otherRoot, services: engines },
      required: ["services"],
    };
    expect(contractRefusal({}, movedEngines)).toBe(
      `${SCHEMA_FILE}: the contract member walk does not reach engines[], the root of the engine members it counts; a manifest schema change that moves it updates the walk in the same pull request`,
    );

    const withFieldName = (fieldName: unknown) => ({
      ...CONTRACT_SCHEMA,
      $defs: { ...CONTRACT_SCHEMA.$defs, fieldName },
    });
    const freeBranch = withFieldName({ oneOf: [{ type: "string", enum: ["host", "region"] }, { type: "string" }] });
    expect(contractRefusal({}, freeBranch)).toBe(
      `${SCHEMA_FILE}: the contract member walk reaches engines[].connection.fields[] and finds no string enum of field names there`,
    );

    // Two branches each holding an enum: every name of each counts.
    const twoEnums = withFieldName({ oneOf: [{ enum: ["host", "region"] }, { enum: ["zone"] }] });
    const measured = measureSchema(
      { ...provider("alpha", ["host", "region"]), ...provider("gamma", ["host", "zone"]) },
      twoEnums,
    );
    expect(measured.baseline.singleConsumers).toEqual({
      "engines[].connection.fields=region": "alpha",
      "engines[].connection.fields=zone": "gamma",
    });
  });

  test("the walk reads a declared name branch at the fields and at a dialog list's field as no contract member", () => {
    const connectionNode = CONTRACT_SCHEMA.$defs.engineDeclaration.properties.connection;
    const declaredName = { type: "string", pattern: "^[a-z][A-Za-z0-9]{0,63}$" };
    const DECLARED = { $ref: "#/$defs/declaredFieldName" };
    /** The contract schema with `items` at the connection's fields and `label` at a dialog label's field. */
    const withConnection = (items: unknown, label: unknown, defs: Record<string, unknown> = {}) => ({
      ...CONTRACT_SCHEMA,
      $defs: {
        ...CONTRACT_SCHEMA.$defs,
        declaredFieldName: declaredName,
        ...defs,
        engineDeclaration: {
          ...CONTRACT_SCHEMA.$defs.engineDeclaration,
          properties: {
            ...CONTRACT_SCHEMA.$defs.engineDeclaration.properties,
            connection: {
              ...connectionNode,
              properties: {
                fields: { type: "array", items },
                dialog: {
                  type: "object",
                  properties: {
                    labels: {
                      type: "array",
                      items: { type: "object", properties: { field: label }, required: ["field"] },
                    },
                  },
                  required: ["labels"],
                },
              },
            },
          },
        },
      },
    });
    const either = { anyOf: [{ $ref: "#/$defs/fieldName" }, DECLARED] };
    const engines = {
      ...provider("alpha", ["host", "region", "brokerMode"]),
      ...provider("gamma", ["host", "tenantNote"]),
    };

    // A name an engine declares for itself is no contract member: only the closed vocabulary's names count, at the
    // fields and at a dialog list's field alike, and the branch adds no optional member.
    const measured = measureSchema(engines, withConnection(either, either));
    expect(measured.baseline.singleConsumers).toEqual({ "engines[].connection.fields=region": "alpha" });
    expect(measured.branchForms).toEqual({});
    const plain = measureSchema(engines, withConnection({ $ref: "#/$defs/fieldName" }, { $ref: "#/$defs/fieldName" }));
    expect(measured.baseline).toEqual(plain.baseline);

    const LABEL = "engines[].connection.dialog.labels[].field";
    const FIELDS = "engines[].connection.fields[]";

    // At the fields, any other free-string branch is refused, inline or behind a reference of another name, and so is
    // an empty anyOf, which reaches no name.
    const noEnum = `${SCHEMA_FILE}: the contract member walk reaches ${FIELDS} and finds no string enum of field names there`;
    const freeStrings: unknown[] = [
      { anyOf: [{ $ref: "#/$defs/fieldName" }, { type: "string" }] },
      { anyOf: [{ $ref: "#/$defs/fieldName" }, { $ref: "#/$defs/otherName" }] },
      { anyOf: [] },
      { anyOf: [{ $ref: "#/$defs/otherName" }, DECLARED] },
    ];
    for (const other of freeStrings) {
      expect({ other, at: contractRefusal({}, withConnection(other, either, { otherName: declaredName })) }).toEqual({
        other,
        at: noEnum,
      });
    }

    // At a dialog list's field, any other anyOf holds branch forms.
    const forms = measureSchema(
      engines,
      withConnection(
        either,
        { anyOf: [{ $ref: "#/$defs/fieldName" }, { $ref: "#/$defs/otherName" }] },
        {
          otherName: declaredName,
        },
      ),
    );
    expect(Object.keys(forms.branchForms)).toEqual([`${LABEL}|fieldName`, `${LABEL}|otherName`]);

    // A declared name beside a branch that is not a reference alone is refused by name, since a branch form there
    // would go uncounted.
    const refusedAt = (keyword: string, at: string) =>
      `${SCHEMA_FILE}: the contract member walk holds a ${keyword} at ${at} with a branch beside #/$defs/declaredFieldName that is not a reference alone, so a branch form there would go uncounted`;
    for (const keyword of ["oneOf", "anyOf"]) {
      for (const beside of [{ type: "string" }, { $ref: "#/$defs/fieldName", description: "a core name" }]) {
        const node = { [keyword]: [DECLARED, beside] };
        expect({ node, at: contractRefusal({}, withConnection(either, node)) }).toEqual({
          node,
          at: refusedAt(keyword, LABEL),
        });
        expect({ node, at: contractRefusal({}, withConnection(node, either)) }).toEqual({
          node,
          at: refusedAt(keyword, FIELDS),
        });
      }
    }
  });

  test("a oneOf branch form stated by one engine is a single-consumer member, and one two engines state is not", () => {
    const measured = measureSchema(
      { ...provider("alpha", ["host"], { slot: FORM }), ...provider("beta", ["host"], { slot: FN }) },
      SLOT_SCHEMA,
    );

    // A required member is no optional one, so the slot counts only by its branches.
    expect(measured.baseline.singleConsumers).toEqual({ "engines[].slot|fn": "beta", "engines[].slot|form": "alpha" });
    expect(measured.branchForms).toEqual({ "engines[].slot|fn": ["beta"], "engines[].slot|form": ["alpha"] });

    const two = measureSchema(
      { ...provider("alpha", ["host"], { slot: FORM }), ...provider("beta", ["host"], { slot: { columns: 3 } }) },
      SLOT_SCHEMA,
    );
    expect(two.baseline.singleConsumers).toEqual({});
    expect(two.branchForms).toEqual({ "engines[].slot|fn": [], "engines[].slot|form": ["alpha", "beta"] });
  });

  test("a branch form is named by its kind const, else its definition, else its index", () => {
    const schema = withEngineMembers(
      {
        estimate: {
          oneOf: [
            { $ref: "#/$defs/prefixForm" },
            { $ref: "#/$defs/sessionAlias" },
            { $ref: "#/$defs/fn" },
            { type: "integer" },
          ],
        },
      },
      ["estimate"],
      {
        prefixForm: {
          type: "object",
          properties: { kind: { const: "prefix" }, prefix: { type: "string" } },
          required: ["kind", "prefix"],
        },
        sessionAlias: { $ref: "#/$defs/sessionForm" },
        sessionForm: { type: "object", properties: { kind: { const: "session-mode" } }, required: ["kind"] },
      },
    );
    const measured = measureSchema(
      {
        ...provider("alpha", ["host"], { estimate: { kind: "prefix", prefix: "EXPLAIN" } }),
        ...provider("gamma", ["host"], { estimate: { kind: "session-mode" } }),
        ...provider("delta", ["host"], { estimate: FN }),
        ...provider("omega", ["host"], { estimate: 3 }),
      },
      schema,
    );

    expect(measured.branchForms).toEqual({
      "engines[].estimate|#3": ["omega"],
      "engines[].estimate|fn": ["delta"],
      "engines[].estimate|prefix": ["alpha"],
      "engines[].estimate|session-mode": ["gamma"],
    });
  });

  test("a oneOf of one form and null is the member at its path, counted once", () => {
    const nullable = { oneOf: [{ $ref: "#/$defs/form" }, { type: "null" }] };
    const schema = withEngineMembers({ optionalHint: nullable, requiredHint: nullable }, ["requiredHint"]);
    const measured = measureSchema(
      {
        ...provider("alpha", ["host"], { optionalHint: FORM, requiredHint: FORM }),
        ...provider("gamma", ["host"], { optionalHint: null, requiredHint: null }),
      },
      schema,
    );

    expect(measured.baseline.singleConsumers).toEqual({
      "engines[].optionalHint": "alpha",
      "engines[].requiredHint": "alpha",
    });
    expect(measured.branchForms).toEqual({});
  });

  test("the contract member walk refuses by name a stated value no branch accepts, and a schema with no $id", () => {
    const alpha = "providers/alpha/libredb-provider.json";
    const beta = "providers/beta/libredb-provider.json";
    const pointer = "/$defs/engineDeclaration/properties/slot";
    expect(contractRefusal(provider("alpha", ["host"], { slot: { other: 1 } }), SLOT_SCHEMA)).toBe(
      `${alpha}: the engine alpha states engines[].slot with a value no branch of the oneOf at ${pointer} accepts`,
    );
    // A value two branches of a oneOf accept is refused too; an anyOf counts it for each.
    const overlapping = (keyword: "oneOf" | "anyOf") =>
      withEngineMembers({ slot: { [keyword]: [{ type: "integer" }, { type: "number" }] } }, ["slot"]);
    expect(contractRefusal(provider("alpha", ["host"], { slot: 2 }), overlapping("oneOf"))).toBe(
      `${alpha}: the engine alpha states engines[].slot with a value 2 branches of the oneOf at ${pointer} accept, where a oneOf admits exactly one`,
    );
    expect(measureSchema(provider("alpha", ["host"], { slot: 2 }), overlapping("anyOf")).branchForms).toEqual({
      "engines[].slot|#0": ["alpha"],
      "engines[].slot|#1": ["alpha"],
    });
    // A package-level branch form counts packages, and is refused naming the package.
    const rooted = {
      ...SLOT_SCHEMA,
      properties: { ...SLOT_SCHEMA.properties, runtime: { oneOf: [{ $ref: "#/$defs/fn" }, { $ref: "#/$defs/form" }] } },
    };
    expect(contractRefusal(manifest("beta", [], { runtime: { other: 1 } }), rooted)).toBe(
      `${beta}: the package beta states runtime with a value no branch of the oneOf at /properties/runtime accepts`,
    );
    // An optional member that is a oneOf is the optional member and each branch form.
    expect(measureSchema(manifest("beta", [], { runtime: FN }), rooted).baseline.singleConsumers).toEqual({
      runtime: "beta",
      "runtime|fn": "beta",
    });

    const { $id, ...noId } = SLOT_SCHEMA;
    expect($id).toBe("urn:test:provider-manifest");
    expect(contractRefusal({}, noId)).toBe(
      `${SCHEMA_FILE}: the contract member walk reaches a oneOf or anyOf branch form at engines[].slot in a schema with no string $id, under which it compiles each branch form and each required member's schema`,
    );
    const unknownKeyword = withEngineMembers({
      slot: { oneOf: [{ $ref: "#/$defs/fn" }, { type: "string", madeUp: 1 }] },
    });
    expect(contractRefusal({}, unknownKeyword)).toStartWith(
      `${SCHEMA_FILE}: the contract member walk cannot compile the schema with ajv: `,
    );
  });

  test("the contract member walk refuses by name two branches of one node with the same name, or two branching nodes at one path", () => {
    const twice = withEngineMembers({ slot: { anyOf: [{ $ref: "#/$defs/fn" }, { $ref: "#/$defs/fn" }] } });
    expect(contractRefusal({}, twice)).toBe(
      `${SCHEMA_FILE}: the contract member walk names two branches of the anyOf at /$defs/engineDeclaration/properties/slot engines[].slot|fn, so it cannot tell their consumers apart`,
    );
    const nested = withEngineMembers({ slot: { oneOf: [{ $ref: "#/$defs/inner" }, { $ref: "#/$defs/form" }] } }, [], {
      inner: { oneOf: [{ $ref: "#/$defs/fn" }, { type: "string" }] },
    });
    expect(contractRefusal({}, nested)).toBe(
      `${SCHEMA_FILE}: the contract member walk reaches two oneOf or anyOf nodes at engines[].slot, /$defs/engineDeclaration/properties/slot and /$defs/inner, so it cannot tell which one a stated value entered`,
    );
  });

  /** A required boolean and a required nullable record, each stated by alpha alone, beside a list of heads. */
  const NONE_MEMBERS = { flag: { type: "boolean" }, record: { type: ["object", "null"] } };
  const statedByAlpha = (none: Record<string, unknown>): Files => ({
    ...provider("alpha", ["host"], { heads: ["top"], flag: true, record: {} }),
    ...provider("gamma", ["host"], { ...none, flag: false, record: null }),
    ...provider("beta", ["host"], { ...none, flag: false, record: null }),
  });

  test("a required member with exactly one none value is stated by holding another value, and making it optional leaves the count unchanged", () => {
    const required = withEngineMembers({ heads: { type: "array", items: { type: "string" } }, ...NONE_MEMBERS }, [
      "heads",
      "flag",
      "record",
    ]);
    const stamped = measureSchema(statedByAlpha({ heads: [] }), required);
    expect(stamped.baseline.singleConsumers).toEqual({
      "engines[].flag": "alpha",
      "engines[].heads": "alpha",
      "engines[].record": "alpha",
    });

    const optional = withEngineMembers(
      { heads: { type: "array", items: { type: "string" }, minItems: 1 }, ...NONE_MEMBERS },
      ["flag", "record"],
    );
    expect(measureSchema(statedByAlpha({}), optional).baseline).toEqual(stamped.baseline);
  });

  test("a required member whose schemas admit null has null as its none value, and one with two none values and no null, with none, or whose schemas admit different none values is not counted", () => {
    const schema = withEngineMembers(
      {
        arrayOrNull: { type: ["array", "null"], items: { type: "string" } },
        falseOrEmpty: { enum: [false, [], "on"] },
        mode: { enum: ["fast", "slow"] },
        tunnel: { oneOf: [{ $ref: "#/$defs/on" }, { $ref: "#/$defs/off" }] },
      },
      ["arrayOrNull", "falseOrEmpty", "mode", "tunnel"],
      {
        on: {
          type: "object",
          properties: { offered: { const: true }, port: { type: "integer" } },
          required: ["offered", "port"],
          additionalProperties: false,
        },
        off: {
          type: "object",
          properties: { offered: { const: false } },
          required: ["offered"],
          additionalProperties: false,
        },
      },
    );
    const none = { arrayOrNull: null, falseOrEmpty: false, mode: "slow", tunnel: { offered: false } };
    const measured = measureSchema(
      {
        ...provider("alpha", ["host"], {
          arrayOrNull: [],
          falseOrEmpty: "on",
          mode: "fast",
          tunnel: { offered: true, port: 22 },
        }),
        ...provider("gamma", ["host"], none),
        ...provider("beta", ["host"], { ...none, falseOrEmpty: [] }),
      },
      schema,
    );

    expect(measured.baseline.singleConsumers).toEqual({
      "engines[].arrayOrNull": "alpha",
      "engines[].tunnel|on": "alpha",
    });
  });
});

describe("stamped required members", () => {
  /** A required list of heads, each engine's none value an empty list. */
  const HEADS_SCHEMA = withEngineMembers({ heads: { type: "array", items: { type: "string" } } }, ["heads"]);
  /** The planted schema's required statementLanguageData admits only null, so every planted engine stamps it. */
  const LANGUAGE_SEGMENT: NeverConvertedSegment = {
    segment: "engines[].statementLanguageData",
    reason: "pinned by the language digest",
  };
  const PROBE_FILE = "sdk/tests/heads.test.ts";
  const PROBE_TITLE = "a statement of heads refuses more";
  /** Alpha, gamma and beta each holding heads at the given value, and the probe. */
  const holding = (alpha: unknown, gamma: unknown, beta: unknown): Files => ({
    ...provider("alpha", ["host"], { heads: alpha }),
    ...provider("gamma", ["host"], { heads: gamma }),
    ...provider("beta", ["host"], { heads: beta }),
    [PROBE_FILE]: `test("${PROBE_TITLE}", () => {});\n`,
  });
  const measureStamped = (
    extra: Files,
    entries: readonly StampedMember[] = [],
    schema: unknown = HEADS_SCHEMA,
    segments: readonly NeverConvertedSegment[] = [LANGUAGE_SEGMENT],
  ) => measureFiles(contractTree(extra, schema), { stampedMembers: entries, neverConvertedSegments: segments });
  const UNCLASSIFIED: StampedMember = { member: "engines[].heads", fails: "unclassified", reason: "not yet read" };
  const CLASSIFIED: StampedMember = {
    member: "engines[].heads",
    fails: "direction",
    probe: { file: PROBE_FILE, test: PROBE_TITLE },
    reason: "a stated head refuses a statement the empty list resolves",
  };
  const refusal = (holders: number, consumers: number) =>
    `STAMPED_MEMBERS: engines[].heads is a required member ${holders} shipped engines or packages hold only at its none value [], and ${consumers} state it; no entry names it: make it optional under the rule in $defs/engineDeclaration's description, or name it in STAMPED_MEMBERS with the rule test it fails and its probe`;

  test("a required member one engine states, held by others at its none value only, is refused unless STAMPED_MEMBERS names it", () => {
    const one = holding(["top"], [], []);

    expect(measureStamped(one).stamped).toEqual([refusal(2, 1)]);
    expect(measureStamped(holding([], [], [])).stamped).toEqual([refusal(3, 0)]);
    for (const entry of [UNCLASSIFIED, CLASSIFIED]) {
      const named = measureStamped(one, [entry]);
      expect({ entry: entry.fails, stamped: named.stamped, stale: named.stale }).toEqual({
        entry: entry.fails,
        stamped: [],
        stale: [],
      });
    }
  });

  test("a required member two engines state and a third holds at its none value is refused until an entry names it, and one every holder states is not", () => {
    const two = holding(["top"], ["top"], []);

    expect(measureStamped(two).stamped).toEqual([refusal(1, 2)]);
    expect(measureStamped(two, [CLASSIFIED]).stamped).toEqual([]);
    expect(measureStamped(holding(["top"], ["top"], ["top"])).stamped).toEqual([]);
  });

  test("a STAMPED_MEMBERS entry is stale when its member is no required member with a none value, lies under a never-converted segment, or is listed twice", () => {
    const optional = withEngineMembers({ heads: { type: "array", items: { type: "string" }, minItems: 1 } });
    expect(measureStamped(holding(["top"], ["a"], ["b"]), [UNCLASSIFIED], optional).stale).toEqual([
      "STAMPED_MEMBERS: engines[].heads is no required member with a none value",
    ]);
    const language = { ...UNCLASSIFIED, member: "engines[].statementLanguageData" };
    expect(measureStamped(holding(["top"], [], []), [UNCLASSIFIED, language]).stale).toEqual([
      "STAMPED_MEMBERS: engines[].statementLanguageData lies under the never-converted segment engines[].statementLanguageData",
    ]);
    const twice = measureStamped(holding(["top"], [], []), [UNCLASSIFIED, UNCLASSIFIED]);
    expect(twice.stale).toEqual(["STAMPED_MEMBERS: engines[].heads is listed twice"]);
    expect(twice.stamped).toEqual([]);
  });

  test("a classified entry names a probe of its form: test code of this repository holding the title, or a test file under libredb-studio's tests/ with a title", () => {
    const one = holding(["top"], [], []);
    const staleOf = (entry: StampedMember, files: Files = one) => measureStamped(files, [entry]).stale;
    const withProbe = (file: string, title: string): StampedMember => ({ ...CLASSIFIED, probe: { file, test: title } });
    const noProbe: StampedMember = { member: CLASSIFIED.member, fails: CLASSIFIED.fails, reason: CLASSIFIED.reason };

    // A probe in libredb-studio is held by its form alone, since this tree cannot read it.
    expect(staleOf(withProbe("tests/unit/lib/heads.test.ts", PROBE_TITLE))).toEqual([]);
    expect(staleOf(withProbe("tests/components/Heads.test.tsx", PROBE_TITLE))).toEqual([]);

    expect(staleOf(noProbe)).toEqual(["STAMPED_MEMBERS: engines[].heads is classified and names no probe"]);
    expect(staleOf(withProbe("", ""))).toEqual([
      'STAMPED_MEMBERS: engines[].heads names the probe "" with no test title',
    ]);
    expect(staleOf(withProbe("tests/unit/lib/heads.test.ts", " "))).toEqual([
      'STAMPED_MEMBERS: engines[].heads names the probe "tests/unit/lib/heads.test.ts" with no test title',
    ]);
    for (const file of ["", "tests/unit/heads.ts", "src/heads.test.ts", "sdk/src/heads.ts"]) {
      expect({ file, stale: staleOf(withProbe(file, PROBE_TITLE)) }).toEqual({
        file,
        stale: [
          `STAMPED_MEMBERS: engines[].heads names the probe ${JSON.stringify(file)}, which is neither test code of this repository nor a test file under libredb-studio's tests/`,
        ],
      });
    }
    expect(staleOf(withProbe("sdk/tests/other.test.ts", PROBE_TITLE))).toEqual([
      "STAMPED_MEMBERS: engines[].heads names the probe sdk/tests/other.test.ts, which the tree does not hold",
    ]);
    expect(staleOf(withProbe(PROBE_FILE, "heads"))).toEqual([
      `STAMPED_MEMBERS: engines[].heads names the probe the test "heads", which ${PROBE_FILE} holds as no whole quoted literal`,
    ]);
    expect(staleOf({ ...UNCLASSIFIED, probe: CLASSIFIED.probe })).toEqual([
      "STAMPED_MEMBERS: engines[].heads is unclassified and names a probe, which only a classified entry has",
    ]);
    expect(staleOf({ ...CLASSIFIED, reason: "" })).toEqual(["STAMPED_MEMBERS: engines[].heads has an empty reason"]);
  });

  test("a stamped member under a never-converted segment is not refused, and a segment the walk does not reach is stale", () => {
    const POLICY: NeverConvertedSegment = {
      segment: "engines[].policy",
      reason: "claims read at their restrictive value",
    };
    const schema = withEngineMembers(
      {
        heads: { type: "array", items: { type: "string" } },
        policy: { type: "object", properties: { x: { type: "boolean" } }, required: ["x"] },
      },
      ["heads", "policy"],
    );
    const files = {
      ...provider("alpha", ["host"], { heads: ["top"], policy: { x: true } }),
      ...provider("gamma", ["host"], { heads: ["top"], policy: { x: false } }),
      ...provider("beta", ["host"], { heads: ["top"], policy: { x: false } }),
    };

    const under = measureStamped(files, [], schema, [LANGUAGE_SEGMENT, POLICY]);
    expect({ stamped: under.stamped, stale: under.stale }).toEqual({ stamped: [], stale: [] });
    expect(measureStamped(files, [], schema).stamped).toEqual([
      "STAMPED_MEMBERS: engines[].policy.x is a required member 2 shipped engines or packages hold only at its none value false, and 1 state it; no entry names it: make it optional under the rule in $defs/engineDeclaration's description, or name it in STAMPED_MEMBERS with the rule test it fails and its probe",
    ]);
    expect(
      measureStamped(holding(["top"], ["top"], ["top"]), [], HEADS_SCHEMA, [LANGUAGE_SEGMENT, POLICY]).stale,
    ).toEqual(["NEVER_CONVERTED_SEGMENTS: engines[].policy is no member the contract member walk reaches"]);
  });

  test("an unclassified entry raises contract.unclassifiedStampedMembers, which fails against the baseline, and classifying it is an improvement", () => {
    const one = holding(["top"], [], []);
    const unclassified = measureStamped(one, [UNCLASSIFIED]).baseline;
    const classified = measureStamped(one, [CLASSIFIED]).baseline;

    expect(unclassified.counters["contract.unclassifiedStampedMembers"]).toBe(1);
    expect(classified.counters["contract.unclassifiedStampedMembers"]).toBe(0);
    // A stale entry counts nothing.
    expect(
      measureStamped(one, [{ ...UNCLASSIFIED, member: "engines[].nothing" }]).baseline.counters[
        "contract.unclassifiedStampedMembers"
      ],
    ).toBe(0);

    expect(compareWithBaseline(classified, unclassified)).toEqual([
      { kind: "worse", message: "contract.unclassifiedStampedMembers: baseline 0, now 1; it may only fall" },
      {
        kind: "worse",
        message:
          "contract.unclassifiedStampedMemberNames: engines[].heads is an unclassified STAMPED_MEMBERS entry, and the baseline does not list it",
      },
    ]);
    expect(compareWithBaseline(unclassified, classified)).toEqual([
      {
        kind: "better",
        message: `contract.unclassifiedStampedMembers: baseline 1, now 0, an improvement; ${REGENERATE}`,
      },
      {
        kind: "better",
        message: `contract.unclassifiedStampedMemberNames: engines[].heads is no longer an unclassified stamped member; ${REGENERATE}`,
      },
    ]);
  });
});

describe("the smallest manifest", () => {
  const smallest = (engines: unknown): Files => ({
    [SMALLEST_MANIFEST_FILE]: `${JSON.stringify({ contract: "0.1", engines }, null, 2)}\n`,
  });
  /** Eight members: two maintenance specs state one name, `engines[].facets.maintenanceSpecs[].title`, once. */
  const ENGINE = {
    id: "exampledb",
    connection: { fields: [], tls: { modes: [] } },
    facets: { maintenanceSpecs: [{ title: null }, { title: null }] },
  };
  const COUNTER = "contract.smallestEngineMembers";
  const NAMES = "contract.smallestEngineMemberNames";

  test("the smallest engine counter is the member count of the SDK's smallest manifest, and a planted member raises it", () => {
    const before = measureFiles(smallest([ENGINE])).baseline;

    expect(before.counters[COUNTER]).toBe(8);
    expect(before.names[NAMES]).toEqual([
      "engines[].connection",
      "engines[].connection.fields",
      "engines[].connection.tls",
      "engines[].connection.tls.modes",
      "engines[].facets",
      "engines[].facets.maintenanceSpecs",
      "engines[].facets.maintenanceSpecs[].title",
      "engines[].id",
    ]);

    const planted = measureFiles(smallest([{ ...ENGINE, connection: { ...ENGINE.connection, refused: [] } }])).baseline;
    expect(compareWithBaseline(before, planted)).toEqual([
      { kind: "worse", message: `${COUNTER}: baseline 8, now 9; it may only fall` },
      {
        kind: "worse",
        message: `${NAMES}: engines[].connection.refused is a member the SDK's smallest manifest states, and the baseline does not list it`,
      },
    ]);
  });

  test("a tree without the smallest manifest counts none, and one stating no engine, two engines or a non-object engine is refused by name", () => {
    expect(measureFiles({}).baseline.counters[COUNTER]).toBe(0);
    expect(() => measureFiles(smallest([]))).toThrow(
      `${SMALLEST_MANIFEST_FILE} states 0 engines, not one, so the smallest engine's members cannot be counted`,
    );
    expect(() => measureFiles(smallest([ENGINE, ENGINE]))).toThrow(
      `${SMALLEST_MANIFEST_FILE} states 2 engines, not one, so the smallest engine's members cannot be counted`,
    );
    expect(() => measureFiles(smallest({ id: "exampledb" }))).toThrow(
      `${SMALLEST_MANIFEST_FILE}: engines is not an array`,
    );
    expect(() => measureFiles(smallest(["exampledb"]))).toThrow(
      `${SMALLEST_MANIFEST_FILE}: its engine is not an object`,
    );
    expect(() => measureFiles({ [SMALLEST_MANIFEST_FILE]: "[]\n" })).toThrow(
      `${SMALLEST_MANIFEST_FILE} is not a JSON object`,
    );
  });
});

describe("the baseline", () => {
  const BEFORE: Files = { ...provider("alpha", ["host", "region"]), ...provider("gamma", ["host"]) };

  test("a manifest member added to one planted manifest raises contract.singleConsumerMembers and fails, naming the member", () => {
    const before = measureContract(BEFORE).baseline;
    const after = measureContract({
      ...BEFORE,
      ...provider("gamma", ["host"], { objects: { keyScan: "offered" } }),
    }).baseline;

    expect(after.counters[SINGLE]).toBe(before.counters[SINGLE] + 1);
    expect(compareWithBaseline(before, after)).toEqual([
      { kind: "worse", message: `${SINGLE}: baseline 1, now 2; it may only fall` },
      {
        kind: "worse",
        message: `${SINGLE_TABLE}: engines[].objects.keyScan is a contract member only one shipped engine or package states, and the baseline does not list it`,
      },
    ]);
  });

  test("a new single-consumer member is refused by name at an unchanged count, and so is a member whose one consumer changed", () => {
    const before = measureContract(BEFORE).baseline;
    const swapped = measureContract({
      ...provider("alpha", ["host", "zone"]),
      ...provider("gamma", ["host"]),
    }).baseline;
    expect(compareWithBaseline(before, swapped)).toEqual([
      {
        kind: "worse",
        message: `${SINGLE_TABLE}: engines[].connection.fields=zone is a contract member only one shipped engine or package states, and the baseline does not list it`,
      },
      {
        kind: "better",
        message: `${SINGLE_TABLE}: engines[].connection.fields=region is no longer a single-consumer member; ${REGENERATE}`,
      },
    ]);

    const moved = measureContract({
      ...provider("alpha", ["host"]),
      ...provider("gamma", ["host", "region"]),
    }).baseline;
    expect(compareWithBaseline(before, moved)).toEqual([
      {
        kind: "worse",
        message: `${SINGLE_TABLE}: engines[].connection.fields=region is stated only by gamma now, and the baseline lists alpha as its one consumer`,
      },
    ]);
  });

  test("the rendered baseline parses back to itself, and a baseline of another shape is refused by name", () => {
    const baseline = measureContract(BEFORE).baseline;
    expect(parseBaseline(renderBaseline(baseline))).toEqual(baseline);

    const suffix = "; the file is generated by bun run contract:ratchet:write and never edited by hand";
    const rendered = JSON.parse(renderBaseline(baseline)) as Record<string, Record<string, unknown>>;
    const refusalOf = (value: unknown) => {
      try {
        parseBaseline(typeof value === "string" ? value : JSON.stringify(value));
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error("parseBaseline accepted the text");
    };
    expect(refusalOf("{")).toStartWith(`${BASELINE_FILE}: the file is not JSON: `);
    expect(refusalOf({ counters: {} })).toBe(
      `${BASELINE_FILE}: the file is not an object with counters, ${SINGLE_TABLE} and names${suffix}`,
    );
    expect(refusalOf({ ...rendered, counters: { ...rendered.counters, extra: 1 } })).toBe(
      `${BASELINE_FILE}: counter extra is not a gate counter${suffix}`,
    );
    expect(refusalOf({ ...rendered, counters: { ...rendered.counters, [SINGLE]: undefined } })).toBe(
      `${BASELINE_FILE}: counter ${SINGLE} is missing${suffix}`,
    );
    expect(refusalOf({ ...rendered, counters: { ...rendered.counters, [SINGLE]: -1 } })).toBe(
      `${BASELINE_FILE}: counter ${SINGLE} is not a non-negative integer${suffix}`,
    );
    expect(refusalOf({ ...rendered, [SINGLE_TABLE]: { member: 1 } })).toBe(
      `${BASELINE_FILE}: ${SINGLE_TABLE}: member does not name its consumer as a string${suffix}`,
    );
    expect(refusalOf({ ...rendered, names: { ...rendered.names, extra: [] } })).toBe(
      `${BASELINE_FILE}: name list extra is not a baseline name list${suffix}`,
    );
    expect(refusalOf({ ...rendered, names: { "contract.smallestEngineMemberNames": [] } })).toBe(
      `${BASELINE_FILE}: name list contract.unclassifiedStampedMemberNames is missing${suffix}`,
    );
    expect(refusalOf({ ...rendered, names: { ...rendered.names, "contract.smallestEngineMemberNames": [1] } })).toBe(
      `${BASELINE_FILE}: name list contract.smallestEngineMemberNames is not a list of strings${suffix}`,
    );
  });
});

describe("the command line", () => {
  function fakeIo(files: Files, committed: string | null) {
    const out = { written: [] as string[], log: [] as string[], error: [] as string[] };
    const io: Io = {
      list: () => Object.keys(files),
      read: tree(files).read,
      readBaseline: () => committed,
      writeBaseline: (text) => out.written.push(text),
      log: (line) => out.log.push(line),
      error: (line) => out.error.push(line),
    };
    return { io, out };
  }
  const NO_LISTS = { secondConsumerPending: [], stampedMembers: [], neverConvertedSegments: [] };
  const lower = contractTree({ ...provider("alpha", ["host"]), ...provider("gamma", ["host"]) });
  const higher = contractTree({ ...provider("alpha", ["host", "region"]), ...provider("gamma", ["host"]) });
  const rendered = (files: Files) => renderBaseline(measureFiles(files).baseline);

  test("a stale baseline, a counter that fell, fails until --write is run, and --write never raises a counter", () => {
    const committed = parseBaseline(rendered(higher));
    expect(compareWithBaseline(committed, measureFiles(lower).baseline).map(({ kind }) => kind)).toEqual([
      "better",
      "better",
    ]);

    const fall = fakeIo(lower, rendered(higher));
    expect(main(["--write"], fall.io, NO_LISTS)).toBe(0);
    expect(fall.out.written).toEqual([rendered(lower)]);
    expect(fall.out.log).toEqual([`Wrote ${BASELINE_FILE}`]);
    expect(compareWithBaseline(parseBaseline(fall.out.written[0] as string), measureFiles(lower).baseline)).toEqual([]);

    const rise = fakeIo(higher, rendered(lower));
    expect(main(["--write"], rise.io, NO_LISTS)).toBe(1);
    expect(rise.out.written).toEqual([]);
    expect(rise.out.error).toEqual([
      `${SINGLE}: baseline 0, now 1; it may only fall`,
      `${SINGLE_TABLE}: engines[].connection.fields=region is a contract member only one shipped engine or package states, and the baseline does not list it`,
      "The baseline is not rewritten: --write never raises a counter.",
    ]);

    // With no committed baseline it writes.
    const first = fakeIo(higher, null);
    expect(main(["--write"], first.io, NO_LISTS)).toBe(0);
    expect(first.out.written).toEqual([rendered(higher)]);
  });

  test("--write refuses a stale entry and a stamped member no entry names, each list with its own closing sentence", () => {
    const schema = withEngineMembers({ heads: { type: "array", items: { type: "string" } } }, ["heads"]);
    const files = contractTree(
      { ...provider("alpha", ["host"], { heads: ["top"] }), ...provider("gamma", ["host"], { heads: [] }) },
      schema,
    );
    const lists = {
      ...NO_LISTS,
      neverConvertedSegments: [{ segment: "engines[].statementLanguageData", reason: "digest" }],
      secondConsumerPending: [{ member: "engines[].absent", engines: ["gamma"], reason: "(#1)" }],
    };
    const { io, out } = fakeIo(files, null);

    expect(main(["--write"], io, lists)).toBe(1);
    expect(out.written).toEqual([]);
    expect(out.error).toEqual([
      "SECOND_CONSUMER_PENDING: engines[].absent is stated by 0 shipped engines or packages, not one",
      "The baseline is not rewritten: remove or correct each stale entry above.",
      "STAMPED_MEMBERS: engines[].heads is a required member 1 shipped engines or packages hold only at its none value [], and 1 state it; no entry names it: make it optional under the rule in $defs/engineDeclaration's description, or name it in STAMPED_MEMBERS with the rule test it fails and its probe",
      "The baseline is not rewritten: make each stamped member above optional under the rule, or name it in STAMPED_MEMBERS.",
    ]);
  });

  test("with no argument it prints every counter and the three reports; any other argument prints the usage", () => {
    const planted = fakeIo(
      contractTree({ ...provider("alpha", ["host"]), ...provider("gamma", ["host"], { slot: FORM }) }, SLOT_SCHEMA),
      null,
    );
    expect(main([], planted.io, NO_LISTS)).toBe(0);
    expect(planted.out.log).toEqual([
      `gate ${SINGLE} 1`,
      "gate contract.unclassifiedStampedMembers 0",
      "gate contract.smallestEngineMembers 0",
      "report contract.singleConsumerMembers.raw 1",
      'report contract.singleConsumerMembers.consumers {"engines[].slot|form":"gamma"}',
      "report contract.secondConsumerPending.members {}",
      'report contract.branchForms.consumers {"engines[].slot|fn":[],"engines[].slot|form":["gamma"]}',
    ]);

    for (const argv of [["--check"], ["--write", "x"], ["x"]]) {
      const usage = fakeIo(lower, null);
      expect({ argv, code: main(argv, usage.io, NO_LISTS) }).toEqual({ argv, code: 2 });
      expect(usage.out.error).toEqual(["Usage: bun scripts/contract-ratchet.ts [--write]"]);
    }
  });
});

describe("the working tree", () => {
  const io = realIo(REPOSITORY_ROOT, path.join(REPOSITORY_ROOT, BASELINE_FILE));
  const files = io.list();
  const measured = measure({ files, read: io.read }, CONTRACT_LISTS);

  test("the working tree's contract is no wider than the committed baseline, every reviewed list is current, and the baseline is exact", () => {
    const committedText = io.readBaseline();
    if (committedText === null) throw new Error(`${BASELINE_FILE} is missing; ${REGENERATE}`);
    const committed: Baseline = parseBaseline(committedText);

    for (const [name, count] of Object.entries(measured.baseline.counters)) {
      console.log(`gate ${name}: ${count} (baseline ${committed.counters[name as keyof Baseline["counters"]]})`);
    }
    expect(measured.stale).toEqual([]);
    expect(measured.stamped).toEqual([]);
    expect(compareWithBaseline(committed, measured.baseline)).toEqual([]);
    expect(committedText === renderBaseline(measured.baseline) ? "exact" : `not exact: ${REGENERATE}`).toBe("exact");
  });

  test("a required member a shipped engine holds only at its none value is refused once its STAMPED_MEMBERS entry is removed", () => {
    expect(STAMPED_MEMBERS.length).toBeGreaterThan(0);
    const refusedMembers: string[] = [];
    for (const removed of STAMPED_MEMBERS) {
      const { stamped } = measure(
        { files, read: io.read },
        { ...CONTRACT_LISTS, stampedMembers: STAMPED_MEMBERS.filter((entry) => entry !== removed) },
      );
      // An entry may also record a verdict on a member every holder states, which is no stamp to refuse.
      expect({
        member: removed.member,
        others: stamped.filter((line) => !line.startsWith(`STAMPED_MEMBERS: ${removed.member} `)),
      }).toEqual({
        member: removed.member,
        others: [],
      });
      if (stamped.length === 1) refusedMembers.push(removed.member);
    }
    expect(refusedMembers.length).toBeGreaterThan(0);
  }, 120_000);
});
