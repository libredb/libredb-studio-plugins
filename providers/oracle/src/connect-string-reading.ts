/**
 * A connect string as node-oracledb's Thin driver reads it, read offline by the driver's own code, so a refusal decides
 * on what the driver would act on rather than on the text's spelling.
 *
 * The driver resolves a connect string in `resolveConnectStr` (lib/impl/parserHelpers.js): a text that does not start
 * with `(` or holds no `)`, and holds `:` or `/`, is Easy Connect, resolved to a descriptor by `EZConnectResolver`,
 * which skips whitespace, reads quoted names and matches names in any letter case; any other text without `(` is a TNS
 * alias, looked up in a tnsnames.ora this reading does not open; and the rest is a descriptor. The descriptor is then
 * parsed by `createNVPair` and read by the navigation nodes' `initFromNVPair` (lib/thin/sqlnet/navNodes.js), whose
 * `params` and addresses' protocols are what the session acts on (`NetworkSession.getAddress`). Only `navigate`, which
 * looks host names up, is not called.
 */
import errors from "oracledb/lib/errors.js";
import EZConnectResolver from "oracledb/lib/thin/sqlnet/ezConnectResolver.js";
import {
  type DescriptionParams,
  NavAddress,
  NavAddressList,
  NavDescription,
  NavDescriptionList,
  type NavNode,
} from "oracledb/lib/thin/sqlnet/navNodes.js";
import { createNVPair } from "oracledb/lib/thin/sqlnet/nvStrToNvPair.js";

/** One description of a connect string: its security entries and its addresses' protocols, as written. */
export interface DescriptionReading {
  readonly params: DescriptionParams;
  readonly protocols: readonly (string | null)[];
}

/**
 * How the driver reads `connectString`: `alias` for a TNS alias, whose descriptor lives in a file not read here, or
 * the descriptions it names. A text the driver cannot read throws the driver's own error, as the driver would.
 */
export function readConnectString(connectString: string): "alias" | readonly DescriptionReading[] {
  const text = connectString.trim();
  let descriptor = text;
  if (!text.includes(")") || text.indexOf("(") !== 0) {
    if (!text.includes(":") && !text.includes("/")) return "alias";
    descriptor = new EZConnectResolver(text).getResolvedUrl();
  }
  const descriptions: DescriptionReading[] = [];
  collect(navigationNode(createNVPair(descriptor)), descriptions);
  return descriptions;
}

/** The navigation node of a top-level entry, as `createNode` in lib/thin/sqlnet/connStrategy.js builds it. */
function navigationNode(nvp: ReturnType<typeof createNVPair>): NavNode {
  const kinds: Record<string, new () => NavNode> = {
    ADDRESS: NavAddress,
    ADDRESS_LIST: NavAddressList,
    DESCRIPTION: NavDescription,
    DESCRIPTION_LIST: NavDescriptionList,
  };
  const Kind = kinds[nvp.name.toUpperCase()];
  if (Kind === undefined) {
    errors.throwErr(errors.ERR_INVALID_CONNECT_STRING_PARAMETERS, `unknown top element ${nvp.name.toUpperCase()}`);
  }
  const node = new Kind();
  node.initFromNVPair(nvp);
  return node;
}

/** Each description under `node`, with the protocols of the addresses under it; a lone address is one of its own. */
function collect(node: NavNode, into: DescriptionReading[]): void {
  if (node instanceof NavDescription) {
    into.push({ params: node.params, protocols: protocolsUnder(node) });
    return;
  }
  if (node instanceof NavAddress || node instanceof NavAddressList) {
    into.push({ params: {}, protocols: protocolsUnder(node) });
    return;
  }
  for (const child of node.children ?? []) collect(child, into);
}

/** The protocols of the addresses under `node`. */
function protocolsUnder(node: NavNode): (string | null)[] {
  if (node instanceof NavAddress) return [node.prot];
  return (node.children ?? []).flatMap(protocolsUnder);
}
