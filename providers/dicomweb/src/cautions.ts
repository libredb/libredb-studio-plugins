/** Test Connection's caution: what the open's search showed of the archive. */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import type { Opened } from "./opening";

const PASSES_OVER: CheckCaution = Object.freeze({
  id: "passes-over-filters",
  text: "This archive answered a study to a search for one that does not exist, so it passes over that filter. The package checks the rows of each answer, and not every difference can be told.",
});

export const checkCautions = ({ passesOver }: Opened): readonly CheckCaution[] => (passesOver ? [PASSES_OVER] : []);
