/** The package's function table: by engine id, then by the name the manifest states at a function slot. */
import { gnmiRowActionRequest, gnmiTreeRequest } from "./requests";

export const GNMI_FUNCTIONS = Object.freeze({ gnmi: Object.freeze({ gnmiTreeRequest, gnmiRowActionRequest }) });
