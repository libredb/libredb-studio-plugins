/** What a definition is shown without, and that one whose secrets cannot be told from the rest is not shown. */
import { describe, expect, test } from "bun:test";
import { shownDefinition, withoutAddressSecrets } from "../../src/secrets";

const CANNOT_READ = "This definition may hold a password in a form this package cannot read, so it is not shown.";
const HEAD = "CREATE EXTERNAL STREAM default.a\n(\n  `raw` string DEFAULT 'SETTINGS password = 1'\n)\n";
const shown = (settings: string, head = HEAD) =>
  shownDefinition(`${head}${settings}`, "external_stream").text.slice(head.length);
const S = "s3cr3t-value";

describe("the settings of an external stream", () => {
  test.each([
    ["password", `'${S}'`],
    ["sasl_password", `'${S}'`],
    ["username", `'${S}'`],
    ["properties", `'a=b;sasl.password=${S}'`],
    ["url", `'https://${S}@x'`],
    ["nobody_knows_it", `'${S}'`],
    ["password", `'a\\'${S}'`],
    ["password", `'a'', type = ''${S}'`],
    ["password", `'a', x = '${S}'`],
    ["password", `$$${S}$$`],
    ["password", `$a$', ${S}$a$`],
    ["password", "123456789"],
    ["PASSWORD", `'${S}'`],
  ])("the value of %s = %s is hidden", (name, value) => {
    const text = shown(`SETTINGS type = 'kafka', ${name} = ${value}, topic = 't'`);
    expect(text).not.toContain(S);
    expect(text).not.toContain("123456789");
    expect(text).toStartWith(`SETTINGS type = 'kafka', ${name} = '[HIDDEN]'`);
    expect(text).toEndWith(", topic = 't'");
  });

  test("are shown where they are known to hold no secret", () => {
    const text =
      "SETTINGS type = 'log', log_files = 'a.log', log_dir = '/var/log', one_message_per_row = 1, topic = 1.5";
    expect(shownDefinition(`${HEAD}${text}`, "external_stream")).toEqual({ text: `${HEAD}${text}`, hides: false });
    expect(shownDefinition(`${HEAD}SETTINGS a = 1`, "external_stream").hides).toBe(true);
  });

  test("may be followed by a comment and by nothing else", () => {
    expect(shown("SETTINGS type = 'log', password = 'x'\nCOMMENT 'mine'")).toEndWith(
      "password = '[HIDDEN]'\nCOMMENT 'mine'",
    );
  });

  test.each([
    "",
    "SETTINGS",
    "SETTINGS type",
    `SETTINGS type = 'a' password = '${S}'`,
    `SETTINGS type = 'a', password '${S}'`,
    `SETTINGS type = 'a', password = concat('${S}')`,
    `SETTINGS type = 'a' COMMENT 'b' password = '${S}'`,
    `SETTINGS type = 'a', password = '${S}`,
    `SETTINGS type = 'a', password = -'${S}'`,
    `SETTINGS type = 'a',`,
  ])("of another form make the whole text one that is not shown: %j", (settings) => {
    expect(() => shown(settings)).toThrow(CANNOT_READ);
  });

  test("are the last ones outside of brackets", () => {
    const text = `SETTINGS type = 'a'\nSETTINGS password = '${S}'`;
    expect(() => shown(`${text} x`)).toThrow(CANNOT_READ);
    expect(() => shown(`(SETTINGS password = '${S}')`)).toThrow(CANNOT_READ);
  });
});

test("a dictionary's passwords and headers are hidden beside what the server hides", () => {
  const text = `CREATE DICTIONARY a (id uint64) PRIMARY KEY id SOURCE(HTTP(URL 'http://u:${S}@x/y' CREDENTIALS(USER 'u' PASSWORD '${S}') HEADERS(HEADER(NAME 'k' VALUE '${S}'))))`;
  const { text: safe, hides } = shownDefinition(text, "dictionary");
  expect(safe).not.toContain(S);
  expect(safe).toContain("URL 'http://[HIDDEN]@x/y'");
  expect(hides).toBe(true);
});

test("the key of a remote function is hidden", () => {
  const text = `CREATE REMOTE FUNCTION f(value string) RETURNS string URL 'https://x/y' AUTH_METHOD 'auth_header' AUTH_HEADER 'X-Key' AUTH_KEY '${S}'`;
  expect(shownDefinition(text, "function")).toEqual({ text: text.replace(`'${S}'`, "'[HIDDEN]'"), hides: true });
  const script =
    "CREATE FUNCTION g(value string) RETURNS string LANGUAGE JAVASCRIPT AS $$function g(value) { return value; }$$";
  expect(shownDefinition(script, "function")).toEqual({ text: script, hides: false });
});

test("the user and the password in front of a host are hidden in every text", () => {
  expect(withoutAddressSecrets(`url('https://a:b@${S}.example/x') and http://c@d`)).toBe(
    `url('https://[HIDDEN]@${S}.example/x') and http://[HIDDEN]@d`,
  );
  expect(withoutAddressSecrets("url('https://a.example/x') = 'me@example'")).toBe(
    "url('https://a.example/x') = 'me@example'",
  );
  for (const secret of ["a b", "a\\'b", "a''b", "a@b", "a/b", "a\\\\"]) {
    expect(withoutAddressSecrets(`url('http://u:${secret}@x/y')`)).toBe("url('http://[HIDDEN]@x/y')");
  }
  const began = performance.now();
  withoutAddressSecrets("://".repeat(300_000));
  expect(performance.now() - began).toBeLessThan(5_000);
  const view = `CREATE VIEW a AS SELECT * FROM url('http://u:${S}@x/y')`;
  expect(shownDefinition(view, "view")).toEqual({
    text: "CREATE VIEW a AS SELECT * FROM url('http://[HIDDEN]@x/y')",
    hides: true,
  });
});

test("a user and a password are hidden without a scheme in front of them too", () => {
  const of = (brokers: string) => withoutAddressSecrets(`SETTINGS brokers = '${brokers}', topic = 'a:b'`);
  expect(of(`u:${S}@one:9092`)).toBe("SETTINGS brokers = '[HIDDEN]@one:9092', topic = 'a:b'");
  expect(of(`u:${S}/x,y@one:9092,u:${S}@two:9092`)).not.toContain(S);
  expect(of(`one\\ u:${S}@two`)).toBe("SETTINGS brokers = 'one\\ [HIDDEN]@two', topic = 'a:b'");
  expect(of(`:${S}@one`)).toBe("SETTINGS brokers = '[HIDDEN]@one', topic = 'a:b'");
  for (const same of ["one:9092,two:9092", "me@example", "12:30 a@b"]) expect(of(same)).toContain(`'${same}'`);
});

test("a parameter of an address is hidden where its name says that it is a secret", () => {
  for (const name of [
    "key",
    "api_KEY",
    "access-token",
    "Secret",
    "password",
    "X-Amz-Signature",
    "sig",
    "auth",
    "to%6Ben",
    "pass",
    "db_pass",
    "pw",
    "jwt",
    "bearer",
    "code",
    "%63ode",
  ]) {
    expect(withoutAddressSecrets(`url('https://x/y?a=1&${name}=${S}&b=2')`)).toBe(
      `url('https://x/y?a=1&${name}=[HIDDEN]&b=2')`,
    );
  }
  expect(withoutAddressSecrets(`'https://x/?X-Amz-Credential=${S}%2F2024#top'`)).toBe(
    "'https://x/?X-Amz-Credential=[HIDDEN]#top'",
  );
  expect(withoutAddressSecrets(`'https://x/#access_token=${S}&page=2'`)).toBe(
    "'https://x/#access_token=[HIDDEN]&page=2'",
  );
  const plain =
    "SELECT a ? b : c, 'https://x/y?page=2&sort=name&%zz=1&passenger=3&zip_code=4&codec=5#top' WHERE token = 'x'";
  expect(withoutAddressSecrets(plain)).toBe(plain);
  const began = performance.now();
  withoutAddressSecrets(`${"?a=".repeat(100_000)}${"':".repeat(200_000)}${"&token".repeat(100_000)}`);
  expect(performance.now() - began).toBeLessThan(1_000);
});

test("a source in which something is hidden is never whole, also where the server hid it", () => {
  const view = (text: string) => shownDefinition(text, "view").hides;
  expect(view("CREATE VIEW a AS SELECT 1")).toBe(false);
  expect(view("CREATE VIEW a AS SELECT * FROM url('https://x/?token=1')")).toBe(true);
  expect(view("CREATE VIEW a AS SELECT * FROM remote('h', 'u', '[HIDDEN]')")).toBe(true);
});

test("a parameter is found behind one that is shown, whatever stands between them", () => {
  for (const mark of ["&", ";", "?", "#"]) {
    expect(withoutAddressSecrets(`'https://x/?a=1${mark}key=${S}&b=2'`)).toBe(
      `'https://x/?a=1${mark}key=[HIDDEN]&b=2'`,
    );
  }
});

test("a user and a password of any length are hidden, and a text made to be slow is read in one pass", () => {
  const long = "x".repeat(20_000);
  for (const [text, shown] of [
    [`'https://${long}${S}@h/'`, "'https://[HIDDEN]@h/'"],
    [`'https://u:${long}${S}@h/'`, "'https://[HIDDEN]@h/'"],
    [`'a:1,${long}:${long}${S}@h:1'`, "'[HIDDEN]@h:1'"],
  ] as const) {
    expect(withoutAddressSecrets(text)).toBe(shown);
  }
  const began = performance.now();
  for (const part of ["://", "a://b ", ",a:", "=a:b", "?a=", "&token=", "a:b@ ", "''", "\\:"]) {
    withoutAddressSecrets(part.repeat(1_048_576 / part.length));
  }
  expect(performance.now() - began).toBeLessThan(2_000);
});
