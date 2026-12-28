/** Which nodes are key material by name, in every shape they come in, and which near names stay visible. */
import { describe, expect, test } from "bun:test";
import { Budget } from "../../src/budget";
import { cellText, parseTargetJson } from "../../src/values";
import { isWithheldName, isWithheldNode, nothingWithheld, withheldWarning, withholdIn } from "../../src/withheld";

const WITHHELD = [
  "admin-password",
  "admin-password-hashed",
  "auth-password",
  "authentication-key",
  "cleartext-key",
  "cleartext-private-key",
  "cleartext-symmetric-key",
  "encrypted-private-key",
  "encrypted-symmetric-key",
  "ha-key",
  "ha-key-hashed",
  "hexadecimal-string",
  "hidden-symmetric-key",
  "key-clear-text",
  "key-passphrase",
  "key-string",
  "key-value",
  "keystring",
  "openconfig-system:password",
  "ospfv2-key",
  "ospfv3-key",
  "passwd",
  "password",
  "PASSWORD",
  "password-hash",
  "password-hashed",
  "pre-shared-key",
  "pre_shared_secret",
  "private-key",
  "radius-secret",
  "secret-key",
  "secret-key-hashed",
  "shared-secret",
  "symmetric-key",
  "wpa2-psk",
  "wpa3-psk",
];

const VISIBLE = [
  "authentication",
  "certificate",
  "community",
  "crypto-algorithm",
  "hashing-policy",
  "key",
  "key-chain",
  "key-id",
  "keychain",
  "md5-hash",
  "password-created-on",
  "password-policy",
  "password-version",
  "private-key-format",
  "private-key-name",
  "psk-identity",
  "public-key",
  "remove-private-as",
  "secret-name",
  "secretary",
  "ssh-key",
  "username",
];

describe("the names", () => {
  test.each(WITHHELD)("%s is withheld", (name) => expect(isWithheldName(name)).toBe(true));
  test.each(VISIBLE)("%s is shown", (name) => expect(isWithheldName(name)).toBe(false));
});

describe("dropping them from a value", () => {
  test("at any depth, in lists and under a prefix, whole containers with what they hold", () => {
    const value = parseTargetJson(
      Buffer.from(
        JSON.stringify({
          user: [
            { username: "a", "m:password-hashed": "$6$x" },
            { username: "b", state: { "ssh-key": "ssh-ed25519 AAAA" } },
          ],
          "shared-secret": { value: "inside", password: "p" },
          "wpa2-psk": ["k1", "k2"],
          "private-key": [{ id: "1" }],
          "key-id": "7",
          usm: { key: "localized" },
          keys: { key: [{ "key-id": "1" }] },
        }),
      ),
      new Budget(),
    );
    const count = nothingWithheld();
    expect(withholdIn(value, count, new Set())).toEqual(["shared-secret", "wpa2-psk", "private-key"]);
    expect(cellText(value)).toBe(
      '{"user":[{"username":"a"},{"username":"b","state":{"ssh-key":"ssh-ed25519 AAAA"}}],"key-id":"7","usm":{},"keys":{"key":[{"key-id":"1"}]}}',
    );
    expect(count).toEqual({ values: 5, containers: 2 });
  });

  test("a node called key is a secret as a leaf, and a list or a container of keys is none", () => {
    for (const secret of ["0a:1b", ["0a"], null]) expect(isWithheldNode("usm:key", secret, new Set())).toBe(true);
    for (const nodes of [{ "key-id": "1" }, [{ "key-id": "1" }]])
      expect(isWithheldNode("key", nodes, new Set())).toBe(false);
  });
});

describe("the warning", () => {
  test("counts, says when a whole container went, and names nothing", () => {
    expect(withheldWarning({ values: 0, containers: 0 })).toBeUndefined();
    expect(withheldWarning({ values: 1, containers: 0 })).toStartWith(
      "1 value was withheld because of the node's name",
    );
    expect(withheldWarning({ values: 3, containers: 0 })).not.toContain("container");
    expect(withheldWarning({ values: 3, containers: 1 })).toEndWith(
      "One of them is a whole container, dropped with everything in it.",
    );
    expect(withheldWarning({ values: 4, containers: 2 })).toEndWith(
      "2 of them are whole containers, dropped with everything in them.",
    );
  });
});
