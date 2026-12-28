/**
 * The rules of a document the editor writes. CouchDB gives the members whose names start with an underscore a meaning
 * of their own, and an id that starts with one names a design document, which holds code the server runs, or a local
 * one; so a written document takes four such members, each in one form, and no such id.
 */
import { isObject } from "./answer";
import { shownName } from "./routes";

const ID_FORM = "_id is a text of at least one character.";
const OWN_ID = "A document's id must not start with _: design documents and local documents are not written here.";
const ATTACHMENTS = "_attachments takes the stubs a read answered: attachments are not uploaded here.";

/** Whether `value` is an attachment a read answered, which keeps the one the document has. */
const isStub = (value: unknown): boolean =>
  isObject(value) && value.stub === true && !Object.hasOwn(value, "data") && !Object.hasOwn(value, "follows");

/** Why `doc` is not written, or undefined where it is; `operation` is what writes it. */
export function refusesDocument(doc: unknown, operation: "put" | "delete" | "bulk_docs"): string | undefined {
  if (!isObject(doc)) return "A document is a JSON object.";
  for (const [name, value] of Object.entries(doc)) {
    if (!name.startsWith("_")) continue;
    switch (name) {
      case "_id":
        if (typeof value !== "string" || value === "") return ID_FORM;
        if (value.startsWith("_")) return OWN_ID;
        break;
      case "_rev":
        if (typeof value !== "string") return "_rev is a text, the revision a read answered.";
        break;
      case "_deleted":
        if (operation === "put") return "Use delete to delete a document.";
        if (value !== true) return "_deleted is true, or is left out.";
        break;
      case "_attachments":
        if (!isObject(value) || !Object.values(value).every(isStub)) return ATTACHMENTS;
        break;
      default:
        return `${shownName(name)} is not a member a document is written with: take it out.`;
    }
  }
  return undefined;
}
