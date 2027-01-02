/** The closed table: which requests there are, and that none of them writes. */
import { expect, test } from "bun:test";
import { bodyOf, DGRAPH_ROUTES, type DgraphRequest, targetOf } from "../../src/routes";

const addressOf = (request: DgraphRequest): string => {
  const { method, path, params } = targetOf(request);
  return `${method} ${path}${params.size === 0 ? "" : `?${params}`}`;
};

test("the table holds these requests and no other", () => {
  expect(
    Object.values(DGRAPH_ROUTES).map(({ method, path, ...rest }) => [
      method,
      path,
      "params" in rest ? rest.params : {},
    ]),
  ).toEqual([
    ["POST", "/query", { ro: "true" }],
    ["POST", "/admin", {}],
    ["GET", "/health", {}],
    ["GET", "/state", {}],
    ["GET", "/debug/prometheus_metrics", {}],
  ]);
  expect(Object.isFrozen(DGRAPH_ROUTES)).toBe(true);
});

test("a query is sent as it was written, to the address that only reads", () => {
  const text = '{ q(func: eq(name, "é\\n")) { name } }\r\n';
  const request = { route: "query", text } as const;
  expect(addressOf(request)).toBe("POST /query?ro=true");
  expect(JSON.parse(bodyOf(request) ?? "")).toEqual({ query: text });
});

test("the values of a sign-in are variables, and its text is always the same", () => {
  const of = (user: string, password: string) =>
    JSON.parse(bodyOf({ route: "login", user, password, namespace: 3 }) ?? "") as { query: string; variables: unknown };
  const hostile = of('a") { x }', "$p }");
  expect(hostile.variables).toEqual({ u: 'a") { x }', p: "$p }", n: 3 });
  expect(hostile.query).toBe(of("b", "c").query);
  expect(hostile.query).not.toContain("refreshJWT");
  expect(addressOf({ route: "login", user: "a", password: "b", namespace: 0 })).toBe("POST /admin");
});

test("what only asks holds no body", () => {
  expect(bodyOf({ route: "health" })).toBeUndefined();
  expect(addressOf({ route: "metrics" })).toBe("GET /debug/prometheus_metrics");
});
