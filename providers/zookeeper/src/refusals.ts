/**
 * A reply's code in words. The server sends no text, so each sentence is the package's, with the path the user wrote
 * and nothing else of the request.
 */
import type { SignIn } from "./connection-options";
import { connectionError, ZookeeperError } from "./errors";
import { parentOf } from "./paths";
import type { NodeRequest } from "./requests";
import { shownSentence } from "./shown";
import { READS_ONLY } from "./word";

/** The codes of the protocol that more than one module asks for. */
export const CODES = Object.freeze({
  unimplemented: -6,
  badArguments: -8,
  noNode: -101,
  noAuth: -102,
  badVersion: -103,
  noChildrenForEphemerals: -108,
  nodeExists: -110,
  notEmpty: -111,
  sessionExpired: -112,
  invalidAcl: -114,
  authFailed: -115,
  sessionMoved: -118,
  notReadOnly: -119,
  sessionClosedNeedsSignIn: -124,
  quotaExceeded: -125,
});

const DIGEST_REFUSED = "The server refused the sign-in.";
export const SASL_REFUSED =
  "The server refused the sign-in: the user or the password is wrong, or its zookeeper.fips-mode is on, as it is by default from ZooKeeper 3.9.";
export const NO_SASL =
  "This server offers no SASL sign-in. Choose Digest, or ask for a JAAS configuration on the server.";
export const NOT_PROVEN =
  "The server did not prove that it knows the password, so the connection was closed. Check Host and Port.";
const OTHER_SIGN_IN = "The server asks for another way to sign in.";
const EXPIRED = "The session has expired. Run the command again.";

/** The longest part of a path a sentence repeats. */
const MAX_SHOWN = 256;

/** A path in a sentence: in one line, and not longer than a sentence can hold. */
function shownPath(path: string): string {
  const shown = shownSentence(path.slice(0, MAX_SHOWN));
  return path.length > MAX_SHOWN ? `${shown}...` : shown;
}

/** A code that says something of the connection and not of a request, or undefined. */
function ofSession(code: number, signIn: SignIn | undefined): ZookeeperError | undefined {
  switch (code) {
    case CODES.authFailed:
      return new ZookeeperError("authentication", signIn?.mechanism === "sasl" ? SASL_REFUSED : DIGEST_REFUSED, code);
    case CODES.sessionClosedNeedsSignIn:
      return new ZookeeperError(
        "authentication",
        signIn === undefined ? `${OTHER_SIGN_IN} Fill in User and Password.` : OTHER_SIGN_IN,
        code,
      );
    case CODES.notReadOnly:
      return connectionError(READS_ONLY);
    case CODES.sessionExpired:
    case CODES.sessionMoved:
      return connectionError(EXPIRED);
    default:
      return undefined;
  }
}

const unknown = (code: number): ZookeeperError =>
  new ZookeeperError("database", `The server answered with the error ${code}.`, code);

/** The failure of a step of the open that was answered with `code`. */
export function openRefusal(code: number, signIn: SignIn | undefined): ZookeeperError {
  return ofSession(code, signIn) ?? unknown(code);
}

const MAY_NOT: Readonly<Record<NodeRequest["name"], string>> = {
  exists: "read",
  getData: "read",
  getChildren: "read",
  count: "read",
  whoami: "read",
  getAcl: "read the access list of",
  create: "create below",
  createContainer: "create below",
  createTtl: "create below",
  setData: "change",
  setAcl: "change the access list of",
  delete: "delete below",
};

const makes = ({ name }: NodeRequest): boolean => name.startsWith("create");

/** The failure of `request`, which the server answered with `code`. */
export function requestRefusal(code: number, request: NodeRequest, signIn: SignIn | undefined): ZookeeperError {
  const session = ofSession(code, signIn);
  if (session !== undefined || !("path" in request)) return session ?? unknown(code);
  const { name, path } = request;
  const query = (message: string): ZookeeperError => new ZookeeperError("query", message, code);
  const node = `The node ${shownPath(path)}`;
  switch (code) {
    case CODES.noNode:
      return query(makes(request) ? `The parent of ${shownPath(path)} does not exist.` : `${node} does not exist.`);
    case CODES.noAuth: {
      // To create and to delete are rights in the access list of the parent.
      const asked = makes(request) || name === "delete" ? parentOf(path) : path;
      return new ZookeeperError("permission", `This sign-in may not ${MAY_NOT[name]} ${shownPath(asked)}.`, code);
    }
    case CODES.badVersion:
      return query(
        "version" in request
          ? `${node} has another version than ${request.version}. Read it again. Nothing was changed.`
          : `${node} has another version.`,
      );
    case CODES.noChildrenForEphemerals:
      return query("The parent is an ephemeral node, which takes no children.");
    case CODES.nodeExists:
      return query(`${node} exists already.`);
    case CODES.notEmpty:
      return query(`${node} has children. Delete them first.`);
    case CODES.invalidAcl:
      return query("The server refused the access list: an entry is wrong, or auth is used without a sign-in.");
    case CODES.quotaExceeded:
      return query("The server has no quota left for this node.");
    case CODES.badArguments:
      return query(
        name === "delete"
          ? "The server refused the arguments. The root and /zookeeper cannot be deleted."
          : "The server refused the arguments.",
      );
    case CODES.unimplemented:
      if (name === "createTtl") {
        return query("This server offers no nodes with a time to live (extendedTypesEnabled).");
      }
      return unknown(code);
    default:
      return unknown(code);
  }
}
