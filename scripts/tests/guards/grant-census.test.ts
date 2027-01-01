/**
 * The grant census: every provider package states each engine's grant in its own manifest, as the engine's `grants`
 * member, and Studio reads it as the engine's register row. This census holds every such grant to the manifest it
 * sits in, so a change to an engine's grammar or statement language data cannot merge with its grant silently read
 * restrictive: the same change states the new digest in the manifest, the line its reviewer reads.
 *
 * For every provider package, the census validates the manifest with the SDK's manifest validator, then, for each
 * engine, requires `grants`, and holds the `grammarSha256` of its composed grant (`composeEngineGrant`, which reads a
 * left-out member at its absent reading) to the digest of the engine's own `sqlText.grammar` (null where it leaves
 * `sqlText` out), and its `languageSha256` to the digest of its own statement language data (null where it leaves
 * that out), each mismatch naming both values as JSON. Digests are recomputed with the SDK's own functions.
 *
 * It holds each claim of `REQUESTED_CLAIMS` to the value the manifest requests for it as well, a left-out request at
 * its absent reading: Studio grants an engine the narrower of the two, and a published manifest states one value.
 * So is the class of each connection field an engine declares for itself: Studio keeps a field whose class is not
 * granted as a secret, and masks its box.
 *
 * A grant with no `languageSha256` reviewed no statement language data, so it may grant only what SQL's own reader
 * gives: Studio's grant register refuses one that grants another statement language, `readsSqlText` false or
 * `decidesAlone` true, and Studio then does not start with the package in its bundled set.
 *
 * It also holds that an engine with an object model states `objects.declaresForeignKeys`. The schema lets a package
 * leave it out, and Studio's own tests require it of every such engine the distribution bundles. They require too that
 * the browser corrects nothing in a box whose placeholder is an address, so such a declared field is typed `verbatim`.
 *
 * Ported from libredb-studio's tests/unit/db/register-package-row-census.test.ts, which read the bundled packages while
 * they lived in its tree. Its reading of each row by Studio's grant register, and the form check between the manifest
 * schema and the register's schema (tests/unit/db/manifest-grant-form.test.ts), read Studio's register and stay there.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type ComposedGrantClaims, composeEngineGrant } from "@libredb/provider-sdk/compose";
import { engineLanguageSha256, grammarSha256 } from "@libredb/provider-sdk/digests";
import {
  type AbsentReadingMember,
  absentReading,
  compileManifestValidator,
  type ProviderManifest,
} from "@libredb/provider-sdk/manifest";
import { providerPackageDirectories } from "../../workspace-packages.mjs";
import { REPOSITORY_ROOT } from "../helpers/planted-root";

const VALIDATOR = compileManifestValidator(
  readFileSync(path.join(REPOSITORY_ROOT, "sdk/src/manifest/manifest.schema.json")),
);

type Engine = ProviderManifest["engines"][number];

/** A request the engine leaves out, at the value its absence reads as. */
const requested = (value: unknown, absent: AbsentReadingMember): unknown => value ?? absentReading(absent);

/**
 * The claims a grant states in the request's own form, each with where the engine requests it. The tunnel is held here
 * too: its grant is the sentence that refuses one, null where the engine offers it. The claims left out take another
 * form in the grant: the agent credential, the denied file access refusal, the server level and the SQL text claims.
 */
const REQUESTED_CLAIMS = {
  writeReach: ({ policy }) => policy.writeReach,
  readsFileAccessPosture: ({ policy }) =>
    requested(policy.readsFileAccessPosture, "engines[].policy.readsFileAccessPosture"),
  readRootsRequired: ({ policy }) => requested(policy.readRootsRequired, "engines[].policy.readRootsRequired"),
  singleWriterFile: ({ policy }) => requested(policy.singleWriterFile, "engines[].policy.singleWriterFile"),
  maskingExemptColumns: ({ policy }) => requested(policy.maskingExemptColumns, "engines[].policy.maskingExemptColumns"),
  exposable: ({ mcp }) => requested(mcp.exposable, "engines[].mcp.exposable"),
  statementRead: ({ mcp }) => requested(mcp.statementRead, "engines[].mcp.statementRead"),
  metadataReadChangesState: ({ mcp }) =>
    requested(mcp.metadataReadChangesState, "engines[].mcp.metadataReadChangesState"),
  agentCredentialRequired: ({ mcp }) => mcp.agentCredentialRequired,
  statementLanguage: ({ agent }) => requested(agent?.statementLanguage, "engines[].agent.statementLanguage"),
  agentReadings: ({ facets }) => requested(facets.agentReadings, "engines[].facets.agentReadings"),
  opensLocalFile: ({ connection }) => connection.opensLocalFile,
  hostPathFields: ({ connection }) => connection.hostPathFields,
  sshTunnel: ({ connection }) => (connection.sshTunnel.offered ? null : connection.sshTunnel.refusal),
} satisfies Partial<Record<keyof ComposedGrantClaims, (engine: Engine) => unknown>>;

/** What the census held and every problem it found. */
interface Census {
  /** `<directory> <engine>` of each engine grant it held, in package and manifest order. */
  readonly held: string[];
  readonly problems: string[];
}

/** The census of the manifests of `directories` under `root`; see the module's docblock. */
function grantCensus(root: string, directories: readonly string[]): Census {
  const held: string[] = [];
  const problems: string[] = [];
  for (const directory of directories) {
    const verdict = VALIDATOR.validate(
      JSON.parse(readFileSync(path.join(root, directory, "libredb-provider.json"), "utf8")),
    );
    if (!verdict.admitted) {
      problems.push(
        `${directory}: the SDK's manifest validator refuses its manifest: ${JSON.stringify(verdict.refusals[0])}`,
      );
      continue;
    }
    const manifest: ProviderManifest = verdict.manifest;
    for (const engine of manifest.engines) {
      if (engine.grants === undefined) {
        problems.push(`${directory} ${engine.id}: the engine states no grants`);
        continue;
      }
      held.push(`${directory} ${engine.id}`);
      const compare = (member: string, stated: string | null, own: string | null): void => {
        if (stated !== own) {
          problems.push(
            `${directory} ${engine.id}: ${member} is ${JSON.stringify(stated)}, its manifest's own is ${JSON.stringify(own)}`,
          );
        }
      };
      const { grants } = composeEngineGrant(engine.grants);
      compare(
        "grammarSha256",
        grants.grammarSha256,
        engine.sqlText === undefined ? null : grammarSha256(engine.sqlText.grammar),
      );
      compare("languageSha256", grants.languageSha256, engineLanguageSha256(engine));
      for (const [claim, request] of Object.entries(REQUESTED_CLAIMS)) {
        const stated = JSON.stringify(grants[claim as keyof typeof REQUESTED_CLAIMS]);
        const own = JSON.stringify(request(engine));
        if (stated !== own) {
          problems.push(`${directory} ${engine.id}: the grant of ${claim} is ${stated}, its manifest requests ${own}`);
        }
      }
      const granted = new Map(grants.connectionFieldClasses.map((row): [string, string] => [row.field, row.class]));
      const addresses = new Set(
        engine.connection.dialog?.placeholders?.filter(({ text }) => text.includes("://")).map(({ field }) => field),
      );
      for (const field of engine.connection.declaredFields ?? []) {
        const control = field.dialog?.control;
        if (control?.kind === "text" && control.typing !== "verbatim" && addresses.has(field.name)) {
          problems.push(
            `${directory} ${engine.id}: the box of ${field.name} shows an address and its typing is ${control.typing}, not verbatim`,
          );
        }
        const stated = granted.get(field.name) ?? "secret";
        if (stated !== field.class) {
          problems.push(
            `${directory} ${engine.id}: the field ${field.name} is granted as ${stated}, its manifest declares it ${field.class}`,
          );
        }
      }
      if (engine.objects !== undefined && engine.objects.declaresForeignKeys === undefined) {
        problems.push(`${directory} ${engine.id}: objects.declaresForeignKeys is not stated`);
      }
      if (grants.languageSha256 === null) {
        const { statementLanguage, readsSqlText, decidesAlone } = grants;
        const unreviewed = [
          ...(statementLanguage === null || statementLanguage === "sql"
            ? []
            : [`statementLanguage ${JSON.stringify(statementLanguage)}`]),
          ...(readsSqlText ? [] : ["readsSqlText false"]),
          ...(decidesAlone ? ["decidesAlone true"] : []),
        ];
        if (unreviewed.length > 0) {
          problems.push(
            `${directory} ${engine.id}: grants ${unreviewed.join(", ")} with languageSha256 null, which Studio's grant register refuses: state the engine's statementLanguageData and its digest`,
          );
        }
      }
    }
  }
  return { held, problems };
}

describe("the grant census", () => {
  test("every engine of every provider package states a grant whose digests are its manifest's own", () => {
    const directories = providerPackageDirectories(REPOSITORY_ROOT) as string[];
    const { held, problems } = grantCensus(REPOSITORY_ROOT, directories);
    expect(problems).toEqual([]);
    expect(new Set(held.map((entry) => entry.split(" ")[0])).size).toBe(directories.length);
  });
});

describe("a planted package", () => {
  const root = mkdtempSync(path.join(tmpdir(), "grant-census-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  /** A real package's manifest, admitted as it is, with its first engine passed through `edit`, in a planted root. */
  function planted(name: string, edit: (engine: Record<string, unknown>) => void): string {
    const source = "providers/sqlite";
    const manifest = JSON.parse(readFileSync(path.join(REPOSITORY_ROOT, source, "libredb-provider.json"), "utf8")) as {
      engines: Record<string, unknown>[];
    };
    edit(manifest.engines[0] as Record<string, unknown>);
    const directory = `providers/${name}`;
    mkdirSync(path.join(root, directory), { recursive: true });
    writeFileSync(path.join(root, directory, "libredb-provider.json"), JSON.stringify(manifest));
    return directory;
  }

  const grantsOf = (engine: Record<string, unknown>) => (engine.grants as { grants: Record<string, unknown> }).grants;

  test("an untouched manifest passes", () => {
    const directory = planted("untouched", () => undefined);
    expect(grantCensus(root, [directory]).problems).toEqual([]);
  });

  test("a stale grammar digest fails, naming both values", () => {
    const directory = planted("grammar", (engine) => {
      grantsOf(engine).grammarSha256 = "0".repeat(64);
    });
    const [problem] = grantCensus(root, [directory]).problems;
    expect(problem).toStartWith(`${directory} sqlite: grammarSha256 is "${"0".repeat(64)}", its manifest's own is "`);
  });

  test("a grammar changed without its digest fails", () => {
    const directory = planted("changed", (engine) => {
      const grammar = (engine.sqlText as { grammar: Record<string, unknown> }).grammar;
      grammar.rawStrings = grammar.rawStrings !== true;
    });
    const { problems } = grantCensus(root, [directory]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toStartWith(`${directory} sqlite: grammarSha256 is "`);
  });

  test("a stale language digest fails", () => {
    const directory = planted("language", (engine) => {
      grantsOf(engine).languageSha256 = "1".repeat(64);
    });
    expect(grantCensus(root, [directory]).problems).toEqual([
      expect.stringContaining(`${directory} sqlite: languageSha256 is "${"1".repeat(64)}"`),
    ]);
  });

  test("a statement language of its own granted with no language digest fails, naming each member", () => {
    const directory = planted("unreviewed", (engine) => {
      delete engine.statementLanguageData;
      engine.agent = { statementLanguage: "plantedread" };
      const grants = grantsOf(engine);
      delete grants.languageSha256;
      Object.assign(grants, { statementLanguage: "plantedread", readsSqlText: false, decidesAlone: true });
    });
    expect(grantCensus(root, [directory]).problems).toEqual([
      expect.stringContaining(
        `${directory} sqlite: grants statementLanguage "plantedread", readsSqlText false, decidesAlone true with languageSha256 null`,
      ),
    ]);
  });

  test("a statement language granted and not requested fails, naming both", () => {
    const directory = planted("ungrounded", (engine) => {
      delete engine.agent;
    });
    expect(grantCensus(root, [directory]).problems).toEqual([
      `${directory} sqlite: the grant of statementLanguage is "sql", its manifest requests null`,
    ]);
  });

  test("a request left out is held at its absent reading, and a claim granted narrower than its request fails too", () => {
    const directory = planted("narrower", (engine) => {
      delete (engine.mcp as Record<string, unknown>).metadataReadChangesState;
      grantsOf(engine).writeReach = "none";
    });
    expect(grantCensus(root, [directory]).problems).toEqual([
      `${directory} sqlite: the grant of writeReach is "none", its manifest requests "open"`,
      `${directory} sqlite: the grant of metadataReadChangesState is false, its manifest requests true`,
    ]);
  });

  test("a tunnel the engine refuses and its grant does not fails, naming both", () => {
    const refusal = "Planted does not run through an SSH tunnel.";
    const directory = planted("tunnel", (engine) => {
      (engine.connection as Record<string, unknown>).sshTunnel = { offered: false, refusal };
      grantsOf(engine).sshTunnel = null;
    });
    expect(grantCensus(root, [directory]).problems).toEqual([
      `${directory} sqlite: the grant of sshTunnel is null, its manifest requests "${refusal}"`,
    ]);
  });

  test("a declared field whose class is not granted, or granted as another one, fails, naming both", () => {
    const field = (name: string, named: string) => ({
      name,
      class: named,
      cacheKey: true,
      fingerprint: false,
      agentIdentity: false,
      dialog: null,
    });
    const directory = planted("field-classes", (engine) => {
      const declaredFields = [
        field("plantedToken", "secret"),
        field("plantedRegion", "public"),
        field("plantedRealm", "identity"),
        field("plantedTenant", "public"),
      ];
      // With no dialog, a field is set by the operator's seed file alone, and says so.
      Object.assign(engine.connection as object, {
        declaredFields,
        seedOnly: { fields: declaredFields.map(({ name }) => name), scope: "set", refusal: "Planted." },
      });
      const { grants, reasons } = engine.grants as { grants: object; reasons: object };
      Object.assign(grants, {
        connectionFieldClasses: [
          { field: "plantedRealm", class: "public" },
          { field: "plantedTenant", class: "public" },
        ],
      });
      Object.assign(reasons, { connectionFieldClasses: "Planted." });
    });
    expect(grantCensus(root, [directory]).problems).toEqual([
      `${directory} sqlite: the field plantedRegion is granted as secret, its manifest declares it public`,
      `${directory} sqlite: the field plantedRealm is granted as public, its manifest declares it identity`,
    ]);
  });

  test("a declared text box that shows an address and lets the browser correct it fails", () => {
    const field = (name: string, typing: string) => ({
      name,
      class: "secret",
      cacheKey: true,
      fingerprint: false,
      agentIdentity: false,
      dialog: { control: { kind: "text", typing }, save: "nonEmpty" },
    });
    const directory = planted("address-typing", (engine) => {
      const connection = engine.connection as { fields: string[]; dialog?: Record<string, unknown> };
      const declaredFields = [
        field("plantedOrigin", "unchecked"),
        field("plantedBucket", "verbatim"),
        field("plantedRealm", "unchecked"),
      ];
      Object.assign(connection, {
        declaredFields,
        fields: [...connection.fields, ...declaredFields.map(({ name }) => name)],
        dialog: {
          ...connection.dialog,
          labels: [
            ...((connection.dialog?.labels as object[]) ?? []),
            ...declaredFields.map(({ name }) => ({ field: name, text: "Planted" })),
          ],
          placeholders: [
            { field: "plantedOrigin", text: "http://planted:1" },
            { field: "plantedBucket", text: "s3://planted/" },
            { field: "plantedRealm", text: "planted" },
          ],
        },
      });
    });
    expect(grantCensus(root, [directory]).problems).toEqual([
      `${directory} sqlite: the box of plantedOrigin shows an address and its typing is unchecked, not verbatim`,
    ]);
  });

  test("an object model that does not say whether the engine declares foreign keys fails", () => {
    const directory = planted("foreign-keys", (engine) => {
      delete (engine.objects as Record<string, unknown>).declaresForeignKeys;
    });
    expect(grantCensus(root, [directory]).problems).toEqual([
      `${directory} sqlite: objects.declaresForeignKeys is not stated`,
    ]);
  });

  test("an engine with no grants fails", () => {
    const directory = planted("ungranted", (engine) => {
      delete engine.grants;
    });
    expect(grantCensus(root, [directory]).problems).toEqual([`${directory} sqlite: the engine states no grants`]);
  });

  test("a manifest the validator refuses fails by its first refusal", () => {
    const directory = planted("refused", (engine) => {
      engine.id = 7;
    });
    expect(grantCensus(root, [directory]).problems[0]).toStartWith(
      `${directory}: the SDK's manifest validator refuses its manifest: `,
    );
  });
});
