/**
 * The connection's workgroup as Athena describes it: whether it runs statements at all, on which engine, where their
 * results go and what one may scan. The open reads it, and so does each health call. A key may run statements in a
 * workgroup it may not read, so a refusal of the read leaves the settings unknown and the session open.
 */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { JsonObject, Send } from "./client";
import { AthenaError, configError, isPermissionRefusal } from "./errors";
import { notAthena, quoted } from "./refusals";

export interface WorkgroupSettings {
  /** Whether the workgroup's own settings hold for every statement, whatever a client asks for. */
  readonly enforced: boolean;
  readonly outputLocation: string | undefined;
  /** Whether Athena keeps the results itself and takes no location. */
  readonly managed: boolean;
  /** The most bytes one statement may scan, or undefined where the workgroup sets no limit. */
  readonly scanLimit: number | undefined;
  /** The engine's own name, bounded and without a credential. */
  readonly engine: string | undefined;
}

export interface Workgroup {
  readonly name: string;
  /** The settings as last read, or undefined where the key may not read them. */
  settings: WorkgroupSettings | undefined;
  /** Whether a statement failed as one whose workgroup changed does, so that the settings are read again. */
  stale: boolean;
}

/** What the name of every engine that runs Athena's SQL begins with. */
const SQL_ENGINE = "Athena engine version";

const objectOf = (value: unknown): JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : {};
const textOf = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

/** The engine `EngineVersion` names, or undefined where it names none. */
export function engineOf(version: unknown, secretForms: readonly string[]): string | undefined {
  const named = textOf(objectOf(version).EffectiveEngineVersion);
  return named === undefined ? undefined : quoted(named, secretForms).slice(0, 128);
}

/** Whether the package can read what `engine` answers; an engine nobody named is taken for Athena's own. */
export function isSqlEngine(engine: string | undefined): boolean {
  return engine === undefined || engine.startsWith(SQL_ENGINE);
}

export function anotherEngine(name: string, engine: string | undefined): string {
  return `The workgroup ${name} runs on ${engine}, which this provider does not support. Choose a workgroup on Athena engine version 3.`;
}

/** The workgroup's settings, undefined where this key may not read them; a workgroup that runs no SQL is refused. */
export async function readWorkgroup(
  send: Send,
  name: string,
  secretForms: readonly string[],
): Promise<WorkgroupSettings | undefined> {
  let body: JsonObject;
  try {
    ({ body } = await send({ operation: "GetWorkGroup", body: { WorkGroup: name } }));
  } catch (error) {
    if (isPermissionRefusal(error)) return undefined;
    if (error instanceof AthenaError && error.facts.code === "InvalidRequestException") {
      throw configError(`Athena does not take the workgroup ${name}: ${error.message}`);
    }
    throw error;
  }
  const { WorkGroup: described } = body;
  if (typeof described !== "object" || described === null || Array.isArray(described)) throw notAthena();
  const { State: state, Configuration } = described as JsonObject;
  if (state === "DISABLED") {
    throw configError(
      `The workgroup ${name} is disabled, so it runs no statement. Enable it in Athena, or enter another workgroup.`,
    );
  }
  const settings = objectOf(Configuration);
  const engine = engineOf(settings.EngineVersion, secretForms);
  if (!isSqlEngine(engine)) throw configError(anotherEngine(name, engine));
  const { BytesScannedCutoffPerQuery: cutoff } = settings;
  return {
    enforced: settings.EnforceWorkGroupConfiguration === true,
    outputLocation: textOf(objectOf(settings.ResultConfiguration).OutputLocation),
    managed: objectOf(settings.ManagedQueryResultsConfiguration).Enabled === true,
    scanLimit: typeof cutoff === "number" && Number.isSafeInteger(cutoff) && cutoff > 0 ? cutoff : undefined,
    engine,
  };
}

/** Whether a location typed in the connection is sent with a statement: not where the workgroup sets its own. */
export function usesTypedLocation({ settings }: Pick<Workgroup, "settings">): boolean {
  return settings === undefined || !(settings.enforced || settings.managed);
}

/** What Test Connection says of the workgroup the open read; it sends nothing. */
export function workgroupCautions(
  workgroup: Pick<Workgroup, "name" | "settings">,
  typedLocation: string | undefined,
): readonly CheckCaution[] {
  const { name, settings } = workgroup;
  if (settings === undefined) {
    return [
      {
        id: "workgroup-unread",
        text: `This key may not read the workgroup ${name}, so its limits and its result location are unknown here. Allow athena:GetWorkGroup.`,
      },
    ];
  }
  const cautions: CheckCaution[] = [];
  if (settings.scanLimit === undefined) {
    cautions.push({
      id: "no-scan-limit",
      text: `The workgroup ${name} sets no limit on what one statement may scan. Unless the workgroup has reserved capacity, AWS bills each statement by what it scans, at least 10 MB, and a LIMIT does not promise a smaller scan.`,
    });
  }
  const typedCounts = usesTypedLocation(workgroup);
  if (!settings.managed && settings.outputLocation === undefined && !(typedCounts && typedLocation !== undefined)) {
    const way = typedCounts
      ? `Enter one here, or set it in the workgroup ${name}.`
      : `Set it in the workgroup ${name}, which takes none from a client.`;
    cautions.push({
      id: "no-result-location",
      text: `No query result location is set, so every statement will fail. ${way}`,
    });
  } else if (typedLocation !== undefined && !typedCounts) {
    cautions.push({
      id: "result-location-unused",
      text: `The workgroup ${name} uses its own result location, so the one entered here is not used.`,
    });
  }
  return cautions;
}
