/**
 * What a cell of the grid is written as, which the manifest names at `sqlWriting.inlineEdit.boundEdit`. Studio hands the
 * text that was typed, and Harper stores a text where it is written as one: a type of the table then refuses it, and in a
 * table without types the number or the truth value of the cell becomes a text. So the text is written as what the
 * column holds (rows.ts says it), and as itself where it is none of that. Studio calls it on its server only.
 */
import type { BoundEditFunction } from "@libredb/provider-sdk/calls";
import { doubleKeepsDigits } from "@libredb/provider-sdk/values";

const NUMBER = /^-?\d+(?:\.\d+)?$/;
const NUMERIC = /^(?:Long|Float|BigInt)$/;

/** The columns that no edit is written to, which the manifest states at `safeguards.inlineEditRefusedColumns` too. */
const NOT_WRITTEN = /^(?:Any|Bytes|Mixed)$/;
const REFUSED =
  "Not editable inline: the column holds an object, a list or bytes, which Harper's SQL cannot write, or values of more than one kind.";

/** The right-hand side of an edit: a number or a truth value as SQL writes it, and null for a text. It throws for a column no edit is written to. */
export const harperBoundEdit: BoundEditFunction = (typed, declared) => {
  if (declared !== null && NOT_WRITTEN.test(declared)) throw new Error(REFUSED);
  const text = typed.trim();
  if (declared === "Boolean" && /^(?:true|false)$/i.test(text)) return text.toUpperCase();
  // A longer number is a BigInt, which Harper reads from a text.
  return declared !== null && NUMERIC.test(declared) && NUMBER.test(text) && doubleKeepsDigits(text) ? text : null;
};

/** The functions the manifest names, by the engine they are of. */
export const HARPER_FUNCTIONS = { harper: { harperBoundEdit } };
