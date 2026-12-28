/** What Test Connection says of a key: rights it does not need, an administrator's reach, and rights the tree lacks. */
import { afterEach, describe, expect, test } from "bun:test";
import { checkCautions } from "../../src/cautions";
import { capturedAuthInfo, type KeyOwner, pagedList } from "../helpers/captures";
import { errorAnswer, type Handler } from "../helpers/fake-server";
import { asked, surfaceFor, type TestSurface } from "../helpers/surface";

const opened: TestSurface[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((each) => each.close()));
});

async function cautions(owner: KeyOwner, rights?: readonly string[], changed: Record<string, Handler> = {}) {
  const under = await surfaceFor(owner, changed, rights);
  opened.push(under);
  const found = await checkCautions(under.surface);
  return { ids: found.map(({ id }) => id), text: found.map(({ text }) => text).join("\n"), asked: asked(under.server) };
}

describe("checkCautions", () => {
  test("a key with the read rights has none", async () => {
    expect((await cautions("application")).ids).toEqual([]);
    expect((await cautions("gateway")).ids).toEqual([]);
    expect((await cautions("organization")).ids).toEqual([]);
    expect((await cautions("user")).ids).toEqual([]);
  });

  test("only a key that lists applications sends a request", async () => {
    expect((await cautions("application")).asked).toEqual([]);
    expect((await cautions("gateway")).asked).toEqual([]);
    expect((await cautions("organization")).asked).toEqual(["/applications?1@1"]);
  });

  test("every right past reading is named", async () => {
    const rights = ["RIGHT_APPLICATION_INFO", "RIGHT_APPLICATION_DEVICES_READ", "RIGHT_APPLICATION_DEVICES_READ_KEYS"];
    const wide = await cautions("application", [...rights, "RIGHT_APPLICATION_TRAFFIC_DOWN_WRITE"]);
    expect(wide.ids).toEqual(["wide-rights"]);
    expect(wide.text).toContain(": RIGHT_APPLICATION_DEVICES_READ_KEYS, RIGHT_APPLICATION_TRAFFIC_DOWN_WRITE.");
  });

  test("a right this release does not know counts as more than reading", async () => {
    const rights = ["RIGHT_GATEWAY_INFO", "RIGHT_GATEWAY_STATUS_READ", "RIGHT_GATEWAY_NEW"];
    expect((await cautions("gateway", rights)).text).toContain("RIGHT_GATEWAY_NEW");
  });

  test("a long list of rights is cut and counted", async () => {
    const many = Array.from({ length: 25 }, (_value, at) => `RIGHT_X_${String.fromCharCode(65 + at)}`);
    const wide = await cautions("application", ["RIGHT_APPLICATION_INFO", "RIGHT_APPLICATION_DEVICES_READ", ...many]);
    expect(wide.text).toContain("RIGHT_X_T and 5 more.");
    expect(wide.text).not.toContain("RIGHT_X_U");
  });

  test("an administrator's key is named", async () => {
    const { ids } = await cautions("administrator");
    expect(capturedAuthInfo("administrator").is_admin).toBe(true);
    expect(ids).toEqual(["admin-key"]);
  });

  test("a right the tree needs and the key lacks is named", async () => {
    const app = await cautions("application", ["RIGHT_APPLICATION_INFO"]);
    expect(app.ids).toEqual(["missing-rights"]);
    expect(app.text).toContain("RIGHT_APPLICATION_DEVICES_READ");
    const organization = await cautions("organization", ["RIGHT_ORGANIZATION_GATEWAYS_LIST"]);
    expect(organization.text).toContain("RIGHT_ORGANIZATION_APPLICATIONS_LIST");
    // Without the right to list applications there is nothing to count.
    expect(organization.asked).toEqual([]);
  });

  test("more applications than the tree shows are counted", async () => {
    const many = pagedList(
      "applications",
      Array.from({ length: 5_001 }, () => ({})),
    );
    const capped = await cautions("user", undefined, { "/applications": many });
    expect(capped.ids).toEqual(["applications-capped"]);
    expect(capped.text).toContain("lists 5,001 applications, and the tree shows the first 5,000");
  });

  test("a failed count is the check's own failure", async () => {
    await expect(
      cautions("user", undefined, { "/applications": errorAnswer(503, "pkg/x:unavailable") }),
    ).rejects.toThrow("HTTP 503");
  });
});
