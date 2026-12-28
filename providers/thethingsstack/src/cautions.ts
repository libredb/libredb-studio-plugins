/**
 * Test Connection's cautions. A key that can do more than read is used, not refused: the package sends reads alone
 * whatever the key allows, but whoever finds such a key can use the rest, so the user is told what it is.
 */
import type { CheckCaution } from "@libredb/provider-sdk/calls";
import { treeList, TREE_LIMIT } from "./objects";
import { readWindow } from "./paging";
import { namedRights } from "./refusals";
import { listsApplications, missingRights, wideRights } from "./rights";
import type { Surface } from "./surface";

export async function checkCautions(surface: Surface): Promise<readonly CheckCaution[]> {
  const { key } = surface;
  const cautions: CheckCaution[] = [];
  const wide = wideRights(key);
  if (wide.length > 0) {
    cautions.push({
      id: "wide-rights",
      text: `This API key can do more than this connection needs: ${namedRights(wide)}. LibreDB Studio only reads, but anyone who holds the key can use these rights. Create a key with read rights only.`,
    });
  }
  if (key.isAdmin) {
    cautions.push({
      id: "admin-key",
      text: "This key belongs to an administrator, so it reaches every application, device and gateway of the server. A key of one application or one organization is enough.",
    });
  }
  const missing = missingRights(key);
  if (missing.length > 0) {
    cautions.push({
      id: "missing-rights",
      text: `This API key lacks ${namedRights(missing)}, so parts of the tree and some reads are refused.`,
    });
  }
  if (listsApplications(key)) {
    const { total } = await readWindow(surface, treeList("applications"), 0, 1);
    if (total !== null && total > TREE_LIMIT) {
      const [all, shown] = [total, TREE_LIMIT].map((count) => count.toLocaleString("en-US"));
      cautions.push({
        id: "applications-capped",
        text: `This API key lists ${all} applications, and the tree shows the first ${shown}. Use a read request for the others.`,
      });
    }
  }
  return cautions;
}
