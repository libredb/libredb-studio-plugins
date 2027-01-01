/**
 * The package's manifest, libredb-provider.json: S3's declaration, its object model, its grants, its presentation, its
 * one caution and the calls its record serves, read as the SDK's validator reads it, the members a test below names
 * held to the legacy declaration, register row and capabilities it was composed from.
 *
 * The legacy texts are copied under tests/fixtures from Studio's tree at the parent of the move (d839b9ab4), as Studio
 * held them: `legacy-declaration.json` is src/lib/db/engine-declarations/s3.json, `legacy-register-row.json` is S3's
 * row of packages/grant-register/src/register.json, and `legacy-capabilities.json` and `legacy-labels.json` are what
 * the legacy `S3Provider` answered from `getCapabilities()` and `getLabels()`. The package imports nothing of Studio's
 * core, so a test below that holds a member to its legacy text reads it from those copies.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { composeEngineGrant, seedAgentCredentialForm } from "@libredb/provider-sdk/compose";
import { compileManifestValidator, composeObjectModel, type ProviderManifest } from "@libredb/provider-sdk/manifest";
import { engineDigests } from "@libredb/provider-sdk/digests";
import manifestJson from "../../libredb-provider.json" with { type: "json" };
import legacyCapabilities from "../fixtures/legacy-capabilities.json" with { type: "json" };
import legacyDeclaration from "../fixtures/legacy-declaration.json" with { type: "json" };
import legacyRow from "../fixtures/legacy-register-row.json" with { type: "json" };

const manifest = manifestJson as unknown as ProviderManifest;
const [engine] = manifest.engines;

describe("the manifest", () => {
  test("the manifest declares region with the class and roles core gave it, and sharingLinks and writes, two modes that refuse where absent", () => {
    // The base's roles (#3309): stored public, framed in the provider cache key, in neither the server fingerprint nor
    // the agent identity, resolved where a seed writes it as a reference, and drawn as an unchecked monospace box whose
    // save writes any text but the empty one, so a box of spaces reaches the format rule.
    expect(engine?.connection.fields).toContain("region");
    expect(engine?.connection.declaredFields).toEqual([
      {
        name: "region",
        class: "public",
        cacheKey: true,
        resolvable: true,
        fingerprint: false,
        agentIdentity: false,
        dialog: { control: { kind: "text", typing: "unchecked", monospace: true }, save: "nonEmpty", icon: "globe" },
      },
      {
        // Public as a connection's read-only mode is: it holds no secret and says nothing of where a credential goes.
        // Framed in the cache key, since an open session was built with one answer to it.
        name: "sharingLinks",
        class: "public",
        cacheKey: true,
        fingerprint: false,
        agentIdentity: false,
        dialog: { control: { kind: "select", offerNone: false }, save: "nonEmpty", icon: "shield" },
      },
      {
        name: "writes",
        class: "public",
        cacheKey: true,
        fingerprint: false,
        agentIdentity: false,
        dialog: { control: { kind: "select", offerNone: false }, save: "nonEmpty", icon: "shield" },
      },
    ]);
    // Neither select offers None, so a connection saved before the field starts at the first choice.
    const choices = [
      { value: "refuse", label: "Not allowed" },
      { value: "allow", label: "Allowed" },
    ];
    expect(engine?.connection.dialog?.options).toEqual([
      { field: "sharingLinks", choices },
      { field: "writes", choices },
    ]);
    const stated = engine?.grants === undefined ? undefined : composeEngineGrant(engine.grants);
    expect(stated?.grants.connectionFieldClasses).toEqual([
      { field: "region", class: "public" },
      { field: "sharingLinks", class: "public" },
      { field: "writes", class: "public" },
    ]);
  });

  test("the manifest validates with the SDK's validator and declares s3 alone", () => {
    const schema = readFileSync(Bun.resolveSync("@libredb/provider-sdk/manifest.schema.json", import.meta.dir));
    const verdict = compileManifestValidator(schema).validate(manifestJson);
    expect(verdict).toMatchObject({ admitted: true });
    expect(manifest.engines.map((declared) => declared.id)).toEqual(["s3"]);
    expect(manifest.contract).toBe("0.1");
    expect(manifest.runtime.entry).toBe("dist/index.mjs");
    // The legacy provider read no environment variable, so the package declares none.
    expect(manifest.runtime.env).toBeUndefined();
  });

  test("the engine states its statement language, s3api, as data, and its metadata-only projections are the legacy capability's", () => {
    expect(legacyDeclaration.statementLanguageData).toBeNull();
    expect(engine?.statementLanguageData?.name).toBe("s3api");
    // The metadata-only projections the agent's reads answer are the legacy capability's, operation by operation.
    const projections = Object.fromEntries(
      (engine?.safeguards.metadataOnly ?? []).map(({ operation, columns }) => [operation, columns]),
    );
    expect(projections).toEqual(legacyCapabilities.metadataOnly as never);
  });

  test("the grants equal the legacy register row but the reasons that named Studio's modules or a document, restated over the package's, and the digest of the package's own language data", () => {
    const stated = engine?.grants === undefined ? undefined : composeEngineGrant(engine.grants);
    if (stated === undefined) throw new Error("The manifest states no grants.");
    // The digest of the language data, as Studio's language digest hashes an engine that states no console as data;
    // providers:key printed the same over a built artifact.
    // The digests are of the manifest's own text, restated when #3253 left its none members out.
    const digests = engineDigests(engine as NonNullable<typeof engine>);
    expect(legacyRow.grants.languageSha256).toBeNull();
    // The register gained metadataEndpoint after the move, false for an engine whose package declares no metadata endpoint.
    // The region's class and its reason came with its declaration (#3309), and sharingLinks' and writes' with presign and the
    // console's writes, which made the write reach guarded.
    expect(stated.grants).toEqual({
      ...legacyRow.grants,
      ...digests,
      metadataEndpoint: false,
      writeReach: "guarded",
      connectionFieldClasses: [
        { field: "region", class: "public" },
        { field: "sharingLinks", class: "public" },
        { field: "writes", class: "public" },
      ],
    } as never);
    const {
      languageSha256: reviewed,
      connectionFieldClasses: classWhy,
      ...reasons
    } = stated.reasons as Record<string, string>;
    expect(classWhy).toContain("stored public before S3 declared it for itself");
    // The reasons are the legacy row's but those that cited a parked document or the legacy provider's guard: a reason
    // states where its claim is held, and after S3's move the package holds each, so each names the package's modules.
    const restated = ["statementRead", "readsSqlText", "decidesAlone", "writeReach"];
    const legacyReasons = legacyRow.reasons as Record<string, string>;
    expect(Object.keys(reasons).sort()).toEqual(Object.keys(legacyReasons).sort());
    for (const [key, reason] of Object.entries(reasons)) {
      if (restated.includes(key)) expect({ key, kept: reason === legacyReasons[key] }).toEqual({ key, kept: false });
      else expect({ key, reason }).toEqual({ key, reason: legacyReasons[key] });
      expect({ key, studio: /src\/lib\/|docs\/|the provider's guard/.test(reason) }).toEqual({ key, studio: false });
    }
    expect(reasons.statementRead).toContain("src/agent-metadata-read.ts");
    expect(reasons.readsSqlText).toContain("src/console/lexer.ts");
    expect(reasons.decidesAlone).toContain("src/confirmation.ts");
    expect(reasons.writeReach).toContain("src/write-policy.ts");
    expect(reasons.writeReach).toContain("src/client.ts");
    expect(reviewed).toStartWith("Agent mode reads one AWS CLI command");
    expect(reviewed).toContain("src/language.ts");
    expect(stated.grants.statementLanguage).toBe("s3api");
  });

  test("the object model is the legacy capabilities' model, its key scan walking levels from the bucket root kind", () => {
    // The model as a session reads it, each member it leaves out at its absent reading (#3252).
    const objects = engine?.objects && composeObjectModel(engine.objects);
    if (objects === undefined) throw new Error("The manifest states no object model.");
    expect(objects.containerLevels).toEqual([]);
    expect(objects.containerLevels).toEqual(legacyCapabilities.containerLevels);
    expect(objects.declaresForeignKeys).toBe(false);
    expect(objects.declaresForeignKeys).toBe(legacyCapabilities.declaresForeignKeys);
    expect(objects.tablesAreDerivedGroupings).toBe(legacyCapabilities.tablesAreDerivedGroupings);
    expect(objects.agentWalkScope).toBeNull();
    // Each kind states every member; the legacy kinds left a member out where it held its default.
    const stated = objects.objectKinds.map((kind, index) =>
      Object.fromEntries(
        Object.entries(kind).filter(([member]) => Object.hasOwn(legacyCapabilities.objectKinds[index] ?? {}, member)),
      ),
    );
    expect(stated).toEqual(legacyCapabilities.objectKinds as never);
    expect(
      objects.objectKinds.map((kind) => [kind.id, kind.hasColumns, kind.enumeratedBy, kind.countIsListing]),
    ).toEqual([
      ["bucket", false, null, true],
      ["object", false, "key-browser", false],
    ]);
    // Nothing of a bucket or an object takes a row write or a source edit: the console writes, and an object takes a file.
    expect(objects.objectKinds.every((kind) => !kind.acceptsRowWrites && !kind.acceptsSourceEdits)).toBe(true);
    // Only an object has content, its stored bytes, and an older version's by its id (#154).
    expect(objects.objectKinds.filter((kind) => kind.hasContent).map((kind) => kind.id)).toEqual(["object"]);
    expect(objects.objectKinds.filter((kind) => kind.hasContentVersions).map((kind) => kind.id)).toEqual(["object"]);
    expect(objects.objectKinds.filter((kind) => kind.takesUpload !== null).map((kind) => kind.id)).toEqual(["object"]);
    expect(objects.keyScan).toEqual(legacyCapabilities.keyScan as never);
    expect(objects.keyScan?.levels).toEqual({ rootKind: "bucket" });
  });

  test("the agent credential is a dedicated pair, required, and the grant takes a dedicated user", () => {
    // The seed credential states its superseding fields alone: its form is the one the form claim names.
    expect(engine?.connection.agentCredential).toEqual({ supersededBy: [] });
    expect(engine?.mcp.agentCredentialRequired).toBe(true);
    expect(engine?.policy.agentCredentialForm).toBe("dedicated-user");
    expect(seedAgentCredentialForm((engine as NonNullable<typeof engine>).policy.agentCredentialForm)).toBe(
      "dedicated-pair",
    );
    expect(engine?.grants?.grants.agentCredentialRequired).toBe(true);
    expect(engine?.grants?.grants.agentCredentialForm).toBe("dedicated-user");
    // The legacy capability said the same: an agent key equal to the connection's own is refused at open.
    expect(legacyCapabilities.agentCredential).toBe("dedicated-user");
  });

  test("the editor write path names the package's own gate, where the legacy declaration proved there was no path", () => {
    // The console has written since the connection's Writes field, so the path is gated and no longer absent.
    const { editor } = engine?.safeguards.writePaths ?? {};
    expect(editor).toEqual({ reach: "gated", gate: { module: "src/write-policy.ts", symbol: "refuseWrite" } });
    expect(legacyDeclaration.safeguards.writePaths.editor.proof).toEqual({
      module: "src/lib/db/providers/objectstore/s3/console/commands.ts",
      symbol: "S3_COMMAND_TABLE",
    });
  });

  test("the editor write path's gate is the one the parser asks for every write of its table, so the grants state a guarded reach", async () => {
    const { gate } = (engine?.safeguards.writePaths.editor ?? {}) as { gate?: { module: string; symbol: string } };
    if (gate === undefined) throw new Error("The manifest states no gate for the editor's write path.");
    const exported = (await import(`../../${gate.module}`)) as Record<string, unknown>;
    const { refuseWrite, S3_WRITE_KINDS } = await import("../../src/write-policy");
    expect(exported[gate.symbol]).toBe(refuseWrite);
    // Every other row of the table is a read (console-commands.test.ts, "the write reach").
    expect(engine?.statementLanguageData?.confirmation.operations).toEqual([...S3_WRITE_KINDS]);
    expect(engine?.grants?.grants.writeReach).toBe("guarded");
    expect(engine?.policy.writeReach).toBe("guarded");
  });

  test("the upload write path names the same gate, which each of its actions asks first (upload.test.ts)", () => {
    expect(engine?.safeguards.writePaths.objectUpload).toEqual({
      reach: "gated",
      gate: { module: "src/write-policy.ts", symbol: "refuseWrite" },
    });
    expect(engine?.grants?.reasons?.writeReach).toContain("src/upload.ts");
  });

  test("the calls offer the console with readOnly and cancel, the tree, the source, the key scan, the object content and the upload, and nothing else", () => {
    expect(manifest.calls).toEqual({
      console: {
        execute: { honours: ["readOnly"] },
        cancel: "offered",
        endScope: "not-offered",
        transaction: "not-offered",
      },
      objects: { tree: "offered", source: "offered", keyScan: "offered", content: "offered", upload: "offered" },
      maintenance: { run: "not-offered", preview: "not-offered" },
      monitoring: { panel: "not-offered", poolStats: "not-offered" },
    });
    // No monitoring panel is offered, so the panel call is not either; health is the mandatory call.
    expect(Object.values(engine?.facets.monitoring ?? {}).every((offer) => offer === "not-offered")).toBe(true);
    expect(engine?.facets).not.toHaveProperty("maintenance");
    expect(legacyCapabilities.supportsMaintenance).toBe(false);
    expect(legacyCapabilities.supportsTransactions).toBe(false);
  });

  test("the no-buckets caution is the legacy probe's sentence", () => {
    // S3_NO_BUCKETS_WARNING of the legacy monitoring-reads.ts at d839b9ab4, the notice Test Connection showed when an
    // unpinned probe listed no bucket.
    expect(engine?.cautions).toEqual([
      {
        id: "no-buckets",
        sentence: "This key lists no bucket. A key limited to one bucket may list none: put that bucket under Bucket.",
      },
    ]);
  });

  test("the engine's own compatibility entry lists MinIO's, Silo's, Garage's, RustFS's and Ceph's versions and the image digests the compose file pins", () => {
    // The package's tests/fixtures/docker/compose.yml, in its order: MinIO is built from the kit in
    // tests/fixtures/docker/minio, so it carries no image digest; the others are pulled by digest.
    expect(manifest.compatibility.slice(0, 1)).toEqual([
      {
        engine: "s3",
        product: "S3-compatible object storage",
        versions: {
          kind: "list",
          list: ["RELEASE.2025-10-15T17-29-55Z", "RELEASE.2026-09-16T00-00-00Z", "2.4.1", "1.0.1", "20.2.5"],
        },
        tested: [
          { version: "RELEASE.2025-10-15T17-29-55Z" },
          {
            version: "RELEASE.2026-09-16T00-00-00Z",
            image: {
              repository: "pgsty/silo",
              digest: "sha256:635197cb9f36d01bee221d34d1c7d7960f6a95c48b0b6c01d99cd13bdae51a46",
            },
          },
          {
            version: "2.4.1",
            image: {
              repository: "dxflrs/garage",
              digest: "sha256:9c96caa2612d3411acc5b0e6701fb238dbfba33e533a6d7d3d811a4b12d0d020",
            },
          },
          {
            version: "1.0.1",
            image: {
              repository: "rustfs/rustfs",
              digest: "sha256:1803faef57627e2d9c2e7d89d655d712ddded5389040054987163043fecb6a3c",
            },
          },
          {
            version: "20.2.5",
            image: {
              repository: "quay.io/ceph/ceph",
              digest: "sha256:4337ac8ac81d40df136e5eac92ca53bb52360a5e039f3d1f7935e729eb5ef42c",
            },
          },
        ],
      },
    ]);
  });

  test("the host hint says what Ceph does with a host name it does not know, and both ways out", () => {
    const hint = engine?.connection.dialog?.hints?.find((entry) => entry.field === "host")?.text;
    expect(hint).toContain(
      "Ceph with rgw_dns_name set takes any other host name, host.docker.internal included, for a bucket name: enter its IP address, or add the name to rgw_dns_name.",
    );
  });

  test("the first compatibility entry names the engine's own product, and five others name the products a user looks for", () => {
    // Studio serves an entry whose product differs from its engine's display name as a wire-compatible relative
    // (server-catalog-compose.ts, declaredRelatives).
    expect(
      manifest.compatibility.map((entry) => [
        entry.engine,
        entry.product,
        entry.tested.map(({ version, image }) => [version, image?.repository]),
      ]),
    ).toEqual([
      ["s3", engine?.displayName, expect.anything()],
      ["s3", "MinIO", [["RELEASE.2025-10-15T17-29-55Z", undefined]]],
      [
        "s3",
        "Garage",
        [
          ["2.4.1", "dxflrs/garage"],
          ["2.6.0", "dxflrs/garage"],
        ],
      ],
      [
        "s3",
        "RustFS",
        [
          ["1.0.1", "rustfs/rustfs"],
          ["1.1.0", "rustfs/rustfs"],
        ],
      ],
      [
        "s3",
        "Ceph",
        [
          ["20.2.5", "quay.io/ceph/ceph"],
          ["21.2.2", "quay.io/ceph/ceph"],
        ],
      ],
      ["s3", "SeaweedFS", [["4.60", "chrislusf/seaweedfs"]]],
    ]);
  });

  test("a product's entry states the versions it was tested with, and the kit's builds by the digests of the engine's own", () => {
    const [own, ...products] = manifest.compatibility;
    for (const { product, versions, tested } of products) {
      expect([product, versions]).toEqual([product, { kind: "list", list: tested.map(({ version }) => version) }]);
      if (product !== "SeaweedFS") expect(own?.tested).toContainEqual(tested[0]);
    }
  });

  test("the image of every product is pinned in the compose file, or named in docs/s3.md where the kit does not start it", () => {
    const kept = ["../fixtures/docker/compose.yml", "../../docs/s3.md"]
      .map((file) => readFileSync(new URL(file, import.meta.url), "utf8"))
      .join("\n");
    const images = manifest.compatibility.flatMap(({ tested }) => tested.map(({ image }) => image));
    const named = images.flatMap((image) => (image === undefined ? [] : [image]));
    expect(named.length).toBeGreaterThan(8);
    expect(
      named.filter(
        ({ repository, digest }) =>
          !kept.split("\n").some((line) => line.includes(repository) && line.includes(digest)),
      ),
    ).toEqual([]);
  });
});

describe("the SQL writing", () => {
  test("the engine takes Studio's standard SQL writing by name instead of restating its record", () => {
    expect(manifest.engines.find((declared) => declared.id === "s3")?.sqlWriting).toBe("standard");
  });
});
