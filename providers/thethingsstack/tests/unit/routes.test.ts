/**
 * The closed table of routes, which is what makes the package read only: every row is one GET whose path is built from
 * checked ids and whose field mask is a constant that asks for no key.
 */
import { describe, expect, test } from "bun:test";
import { requestTarget, type RouteId, THETHINGSSTACK_ROUTES } from "../../src/routes";
import { SECRET_MEMBER_NAMES } from "../helpers/secret-names";

const IDS = { application: "app1", device: "otaa-1", gateway: "gw1" };
const ALL = Object.keys(THETHINGSSTACK_ROUTES) as RouteId[];

describe("the route table", () => {
  test("holds ten routes, spelled out here", () => {
    const table = ALL.map((id) => {
      const { server, orders } = THETHINGSSTACK_ROUTES[id];
      const page = orders === undefined ? undefined : { limit: 1, page: 1, order: orders[0] as string };
      return [id, server, requestTarget(id, IDS, page).pathname];
    });
    expect(table).toEqual([
      ["authInfo", "identity", "/api/v3/auth_info"],
      ["applications", "identity", "/api/v3/applications"],
      ["application", "identity", "/api/v3/applications/app1"],
      ["devices", "identity", "/api/v3/applications/app1/devices"],
      ["device", "identity", "/api/v3/applications/app1/devices/otaa-1"],
      ["networkDevice", "main", "/api/v3/ns/applications/app1/devices/otaa-1"],
      ["applicationDevice", "main", "/api/v3/as/applications/app1/devices/otaa-1"],
      ["gateways", "identity", "/api/v3/gateways"],
      ["gateway", "identity", "/api/v3/gateways/gw1"],
      ["gatewayConnection", "main", "/api/v3/gs/gateways/gw1/connection/stats"],
    ]);
  });

  test("cannot be changed", () => {
    expect(Object.isFrozen(THETHINGSSTACK_ROUTES)).toBe(true);
    for (const id of ALL) {
      expect(Object.isFrozen(THETHINGSSTACK_ROUTES[id])).toBe(true);
      expect(Object.isFrozen(THETHINGSSTACK_ROUTES[id].mask)).toBe(true);
      expect(Object.isFrozen(THETHINGSSTACK_ROUTES[id].path)).toBe(true);
    }
  });

  test("no field mask names a key, a member under one, or the parent of one", () => {
    // The parents hold keys: a mask that names a parent asks for everything under it.
    const parents = ["session", "mac_state", "pending_session", "pending_mac_state", "mac_state.pending_requests"];
    for (const id of ALL) {
      const { mask, treeMask = [] } = THETHINGSSTACK_ROUTES[id];
      for (const field of [...mask, ...treeMask]) {
        expect(field.split(".").filter((member) => SECRET_MEMBER_NAMES.includes(member))).toEqual([]);
        expect(parents).not.toContain(field);
      }
    }
  });
});

describe("requestTarget", () => {
  test("sends the route's own mask and nothing else on a single record", () => {
    const { params } = requestTarget("applicationDevice", IDS);
    expect([...params]).toEqual([["field_mask", "formatters.up_formatter,formatters.up_formatter_parameter"]]);
    expect([...requestTarget("authInfo", {}).params]).toEqual([]);
    expect([...requestTarget("gatewayConnection", IDS).params]).toEqual([]);
  });

  test("a list carries its page and one of its own orders", () => {
    const { params } = requestTarget("devices", IDS, { limit: 100, page: 3, order: "-last_seen_at" });
    expect(params.get("limit")).toBe("100");
    expect(params.get("page")).toBe("3");
    expect(params.get("order")).toBe("-last_seen_at");
    expect(params.get("field_mask")).toBe(THETHINGSSTACK_ROUTES.devices.mask.join(","));
  });

  test("the tree asks a list for the little it shows", () => {
    const masks = (["applications", "devices", "gateways"] as const).map((id) => {
      const order = THETHINGSSTACK_ROUTES[id].orders?.[0] as string;
      return requestTarget(id, IDS, { limit: 1, page: 1, order, tree: true }).params.get("field_mask");
    });
    expect(masks).toEqual(["name", "last_seen_at,activated_at", "name"]);
  });

  test("an id outside the server's form builds no path", () => {
    for (const bad of ["../x", "a/b", "App1", "x", undefined]) {
      expect(() => requestTarget("application", { application: bad })).toThrow("not a valid id");
    }
  });

  test("an order, a page or a limit outside the route's own is refused", () => {
    expect(() => requestTarget("gateways", {}, { limit: 1, page: 1, order: "last_seen_at" })).toThrow("order");
    expect(() => requestTarget("gateways", {}, { limit: 1001, page: 1, order: "name" })).toThrow("page");
    expect(() => requestTarget("gateways", {}, { limit: 0, page: 1, order: "name" })).toThrow("page");
    expect(() => requestTarget("gateways", {}, { limit: 10, page: 0, order: "name" })).toThrow("page");
    expect(() => requestTarget("gateways", {})).toThrow("page");
    expect(() => requestTarget("gateway", IDS, { limit: 1, page: 1, order: "name" })).toThrow("page");
  });
});
