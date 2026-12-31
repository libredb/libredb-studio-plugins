/**
 * SNMP's presentation, as its manifest states it: the labels, the icon and the identity colour Studio drew for it
 * before it moved into this package. The legacy values are read from Studio's tree at d2654e78b, and the icon and the
 * colour stood unchanged at 91593a3d5, the parent of the move that deleted them: the labels from
 * `legacy-capabilities.json` (the legacy `SnmpProvider.getLabels()`), the `SnmpIcon` component's own shapes in
 * element order (src/components/icons/db-icons.tsx) and its `DB_UI_CONFIG` row's colour, `text-hue-mauve`
 * (src/lib/db-ui-config.ts). The package imports nothing of Studio's core, so the icon and colour are literals.
 */
import { describe, expect, test } from "bun:test";
import manifestJson from "../../libredb-provider.json" with { type: "json" };
import legacyCapabilities from "../fixtures/legacy-capabilities.json" with { type: "json" };

/**
 * `SnmpIcon` at d2654e78b: a tree of three branches with its leaves, the last one filled, and a box above it. The
 * component drew the seven shapes of MTConnect's icon under these ten, which the manifest leaves out.
 */
const LEGACY_ICON = {
  shapes: [
    { circle: { cx: 5, cy: 5, r: 2 } },
    { path: { d: "M5 7 V17" } },
    { path: { d: "M5 9.5 H11" } },
    { path: { d: "M5 13.5 H11" } },
    { path: { d: "M5 17 H11" } },
    { circle: { cx: 13.5, cy: 9.5, r: 1.6 } },
    { circle: { cx: 13.5, cy: 13.5, r: 1.6 } },
    { circle: { cx: 13.5, cy: 17, r: 1.6, fill: "currentColor" } },
    { rect: { x: 17.5, y: 3, width: 4, height: 5.5, rx: 1 } },
    { path: { d: "M19.5 8.5 V11 H13.5" } },
  ],
};

describe("the presentation", () => {
  test("the manifest's presentation equals the legacy labels, icon and colour, less the written-in text the language data states and MTConnect's icon", () => {
    const [engine] = manifestJson.engines as { id: string; presentation?: unknown }[];
    expect(engine?.id).toBe("snmp");
    // `statementLanguage` is plan mode's "written in" text, which the engine's statement language data states as its
    // `writtenIn`; it is no presentation label.
    const { statementLanguage, ...labels } = legacyCapabilities.labels;
    expect(statementLanguage).toStartWith("one SNMP console command this editor runs");
    // The legacy row's class, `text-hue-mauve`, less its `text-` prefix.
    expect(engine?.presentation).toEqual({ labels, icon: LEGACY_ICON, color: "hue-mauve" });
  });
});
