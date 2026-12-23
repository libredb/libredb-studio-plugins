/**
 * The closed management route table: the routes Studio calls and nothing else, each name encoded once per segment,
 * dot segments and empty names refused before any request, and the default exchange addressed as amq.default.
 */
import { describe, expect, test } from "bun:test";
import { QueryError } from "../../src/errors";
import { MANAGEMENT_ROUTES, type ManagementRouteId, type RouteParts, routeTarget } from "../../src/management/routes";

const ADDRESS_SENTENCE =
  "Studio cannot address a virtual host, queue, stream or exchange named . or .. over the management API.";
const EMPTY_SENTENCE =
  "Studio cannot address a virtual host, queue, stream or exchange with an empty name over the management API.";

/** The path and the decoded query of one route, as a key a reader can compare. */
function line(id: ManagementRouteId, parts: RouteParts = {}, prefix = ""): string {
  const { pathname, params } = routeTarget(id, parts, prefix);
  return params === undefined ? pathname : `${pathname}?${[...params].map(([k, v]) => `${k}=${v}`).join("&")}`;
}

describe("the route table", () => {
  test("holds exactly the thirty-seven routes some method calls", () => {
    expect(Object.keys(MANAGEMENT_ROUTES).sort()).toEqual(
      [
        "alarms",
        "exchange",
        "exchange-bindings-destination",
        "exchange-bindings-source",
        "exchanges-page",
        "extensions",
        "operator-policies",
        "overview-full",
        "overview-version",
        "policies",
        "queue",
        "queue-bindings",
        "queues-page",
        "queues-read",
        "queues-read-all",
        "exchanges-read",
        "exchanges-read-all",
        "bindings-read",
        "bindings-read-all",
        "policies-read",
        "policies-read-all",
        "consumers-read",
        "consumers-read-all",
        "connections-read",
        "connections-read-all",
        "channels-read",
        "channels-read-all",
        "nodes",
        "statistics",
        "stream-tracking",
        "stream-type",
        "streams-page",
        "queue-check",
        "feature-flags",
        "queue-peek",
        "vhosts",
        "whoami",
      ].sort(),
    );
  });

  test("builds every route's path and query exactly", () => {
    const v = { vhost: "/" };
    const q = { vhost: "/", name: "orders" };
    expect(line("whoami")).toBe("/api/whoami");
    expect(line("overview-version")).toBe("/api/overview?columns=rabbitmq_version,product_name");
    expect(line("overview-full")).toBe(
      "/api/overview?columns=rabbitmq_version,product_name,management_version,disable_stats,queue_totals,object_totals,message_stats",
    );
    expect(line("vhosts")).toBe("/api/vhosts");
    expect(line("queues-page", v)).toBe(
      "/api/queues/%2F?disable_stats=true&enable_queue_totals=true&page=1&page_size=500&sort=name&columns=name,type,state,messages,messages_ready,messages_unacknowledged",
    );
    expect(line("streams-page", v)).toBe(
      "/api/queues/%2F?disable_stats=true&page=1&page_size=500&sort=type&sort_reverse=true&columns=name,type,state",
    );
    expect(line("exchanges-page", v)).toBe(
      "/api/exchanges/%2F?page=1&page_size=500&sort=name&columns=name,type,durable,auto_delete,internal",
    );
    expect(line("queue", q)).toBe("/api/queues/%2F/orders");
    expect(line("stream-type", q)).toBe("/api/queues/%2F/orders?columns=type,online,members&disable_stats=true");
    expect(line("queue-check", q)).toBe(
      "/api/queues/%2F/orders?columns=type,state,exclusive,arguments,effective_policy_definition&disable_stats=true",
    );
    expect(line("feature-flags")).toBe("/api/feature-flags?columns=name,state");
    expect(line("queue-peek", q)).toBe("/api/queues/%2F/orders/get");
    expect(line("exchange", q)).toBe("/api/exchanges/%2F/orders");
    expect(line("queue-bindings", q)).toBe("/api/queues/%2F/orders/bindings");
    expect(line("exchange-bindings-source", q)).toBe("/api/exchanges/%2F/orders/bindings/source");
    expect(line("exchange-bindings-destination", q)).toBe("/api/exchanges/%2F/orders/bindings/destination");
    expect(line("policies", v)).toBe("/api/policies/%2F");
    expect(line("operator-policies", v)).toBe("/api/operator-policies/%2F");
    expect(line("alarms")).toBe("/api/health/checks/alarms");
    expect(line("extensions")).toBe("/api/extensions");
    expect(line("stream-tracking", q)).toBe("/api/stream/%2F/orders/tracking");
  });

  test("every route is a GET but the peek, with a fixed label that names no path, and one limiter", () => {
    for (const route of Object.values(MANAGEMENT_ROUTES)) {
      expect(route.label).toMatch(/^the [a-z ]+$/);
      expect(route.label).not.toContain("/");
      expect(["management", "bindings", "peek"]).toContain(route.limiter);
    }
    const bindings = Object.values(MANAGEMENT_ROUTES)
      .filter((r) => r.limiter === "bindings")
      .map((r) => r.id);
    expect(bindings.sort()).toEqual([
      "bindings-read",
      "bindings-read-all",
      "channels-read",
      "connections-read",
      "consumers-read",
      "consumers-read-all",
      "exchange-bindings-destination",
      "exchange-bindings-source",
      "queue-bindings",
    ]);
    const peeks = Object.values(MANAGEMENT_ROUTES).filter((r) => r.limiter === "peek");
    expect(peeks.map((r) => r.id)).toEqual(["queue-peek"]);
    const posts = Object.values(MANAGEMENT_ROUTES).filter((r) => r.method !== "GET");
    expect(posts.map((r) => [r.id, r.method])).toEqual([["queue-peek", "POST"]]);
    const statusOnly = Object.values(MANAGEMENT_ROUTES)
      .filter((r) => r.statusOnly)
      .map((r) => r.id);
    expect(statusOnly).toEqual(["stream-tracking"]);
  });

  test("caps each answer at the size its route allows", () => {
    const caps = Object.fromEntries(Object.values(MANAGEMENT_ROUTES).map((r) => [r.id, r.maxResponseBytes]));
    const small = 65_536;
    const mid = 1_048_576;
    const big = 16_777_216;
    expect(caps).toEqual({
      whoami: small,
      "overview-version": small,
      "overview-full": small,
      vhosts: mid,
      "queues-page": mid,
      "queues-read": mid,
      "queues-read-all": mid,
      "exchanges-read": mid,
      "exchanges-read-all": mid,
      "bindings-read": big,
      "bindings-read-all": big,
      "policies-read": mid,
      "policies-read-all": mid,
      "consumers-read": big,
      "consumers-read-all": big,
      "connections-read": big,
      "connections-read-all": mid,
      "channels-read": big,
      "channels-read-all": mid,
      nodes: mid,
      statistics: small,
      "streams-page": mid,
      "exchanges-page": mid,
      queue: mid,
      "stream-type": small,
      exchange: mid,
      "queue-bindings": big,
      "exchange-bindings-source": big,
      "exchange-bindings-destination": big,
      policies: mid,
      "operator-policies": mid,
      alarms: small,
      extensions: small,
      "stream-tracking": small,
      "queue-check": mid,
      "feature-flags": small,
      "queue-peek": big,
    });
  });

  test("no route pairs enable_queue_totals with a sort other than name, and no listing but the bindings asks for arguments", () => {
    for (const id of Object.keys(MANAGEMENT_ROUTES) as ManagementRouteId[]) {
      const { params } = routeTarget(id, { vhost: "v", name: "n", listing: { sort: "messages", limit: 1 } }, "");
      if (params === undefined) continue;
      if (params.get("enable_queue_totals") === "true") expect(params.get("sort")).toBe("name");
      // A binding's arguments are what it routes by; a queue's are its declarer's, of any size, asked for of one alone.
      if (!id.startsWith("bindings-") && id !== "queue-check")
        expect(params.get("columns") ?? "").not.toContain("arguments");
      expect(params.has("name")).toBe(false);
      expect(params.has("use_regex")).toBe(false);
    }
  });

  test("a console read sorts and filters by its request's parts alone: one page, a closed sort, a plain name", () => {
    const columns =
      "columns=vhost,name,type,state,messages,messages_ready,messages_unacknowledged,consumers,consumer_capacity,message_bytes,message_stats.publish_details.rate,message_stats.deliver_get_details.rate,message_stats.ack_details.rate";
    const sorts = { name: "sort=name" } as Record<string, string>;
    for (const sort of ["messages", "messages_ready", "messages_unacknowledged"])
      sorts[sort] = `sort=${sort}&sort_reverse=true`;
    for (const [sort, query] of Object.entries(sorts) as [never, string][]) {
      expect(line("queues-read-all", { listing: { sort, limit: 100 } })).toBe(
        `/api/queues?${columns}&page=1&page_size=100&${query}`,
      );
      expect(line("queues-read", { vhost: "/", listing: { sort, limit: 7, name: "a&b=c" } })).toBe(
        `/api/queues/%2F?${columns}&page=1&page_size=7&${query}&name=a&b=c&use_regex=false`,
      );
    }
    const { params } = routeTarget("queues-read-all", { listing: { sort: "name", limit: 1, name: "a&b=c" } }, "");
    expect(params?.toString()).toContain("&name=a%26b%3Dc&use_regex=false");
  });

  test("the other console reads ask for their columns, and the paged ones for one page in a fixed order", () => {
    const v = { vhost: "/" };
    const listing = { limit: 100, name: "a" };
    const page = "&page=1&page_size=100&name=a&use_regex=false";
    const exchange = "?columns=vhost,name,type,durable,internal,policy&sort=name";
    expect(line("exchanges-read", { ...v, listing })).toBe(`/api/exchanges/%2F${exchange}${page}`);
    expect(line("exchanges-read-all", { listing })).toBe(`/api/exchanges${exchange}${page}`);
    const connection = "?columns=name,user_provided_name,user,vhost,peer_host,peer_port,state,channels";
    expect(line("connections-read", { ...v, listing })).toBe(`/api/vhosts/%2F/connections${connection}`);
    expect(line("connections-read-all", { listing })).toBe(
      `/api/connections${connection}&sort=channels&sort_reverse=true${page}`,
    );
    const channel =
      "?columns=name,connection_details.name,number,vhost,user,messages_unacknowledged,prefetch_count,consumer_count,state";
    expect(line("channels-read", { ...v, listing })).toBe(`/api/vhosts/%2F/channels${channel}`);
    expect(line("channels-read-all", { listing })).toBe(
      `/api/channels${channel}&sort=messages_unacknowledged&sort_reverse=true${page}`,
    );
    const binding = "?columns=vhost,source,destination,destination_type,routing_key,arguments";
    expect(line("bindings-read", v)).toBe(`/api/bindings/%2F${binding}`);
    expect(line("bindings-read-all")).toBe(`/api/bindings${binding}`);
    expect(line("policies-read", v)).toBe("/api/policies/%2F");
    expect(line("policies-read-all")).toBe("/api/policies");
    const consumer =
      "?columns=queue.vhost,queue.name,channel_details.connection_name,channel_details.number,channel_details.user,channel_details.peer_host,channel_details.peer_port,prefetch_count,ack_required,active";
    expect(line("consumers-read", v)).toBe(`/api/consumers/%2F${consumer}`);
    expect(line("consumers-read-all")).toBe(`/api/consumers${consumer}`);
    expect(line("nodes")).toBe(
      "/api/nodes?columns=name,running,mem_used,mem_limit,mem_alarm,disk_free,disk_free_limit,disk_free_alarm,fd_used,fd_total,partitions",
    );
    expect(line("statistics")).toBe("/api/overview?columns=disable_stats");
  });

  test("no route is an administrator's: definitions, users, permissions, parameters and the like", () => {
    for (const id of Object.keys(MANAGEMENT_ROUTES) as ManagementRouteId[]) {
      const [, , ...segments] =
        line(id, { vhost: "v", name: "n", listing: { limit: 1 } })
          .split("?")[0]
          ?.split("/") ?? [];
      for (const word of [
        "definitions",
        "users",
        "permissions",
        "topic-permissions",
        "parameters",
        "global-parameters",
      ])
        expect(segments).not.toContain(word);
    }
  });

  test("a console read is not addressed without its parts, and no other route takes them", () => {
    expect(() => routeTarget("queues-read-all", {}, "")).toThrow("queues-read-all");
    const listing = { sort: "messages", limit: 1, name: "x" } as const;
    expect(line("vhosts", { listing })).toBe("/api/vhosts");
  });

  test("the overview routes never ask for cluster_name", () => {
    for (const id of ["overview-version", "overview-full"] as const) {
      expect(routeTarget(id, {}, "").params?.get("columns")).not.toContain("cluster_name");
    }
  });
});

describe("names in paths", () => {
  test("encodes each name once per segment, so a vhost named %2F is %252F and / is %2F", () => {
    expect(line("queue", { vhost: "%2F", name: "a/b" })).toBe("/api/queues/%252F/a%2Fb");
    expect(line("queue", { vhost: "a b", name: "x,y" })).toBe("/api/queues/a%20b/x%2Cy");
    expect(line("queue", { vhost: '"q"', name: "x?y#z" })).toBe("/api/queues/%22q%22/x%3Fy%23z");
    expect(line("queue", { vhost: "v", name: `\n${String.fromCodePoint(0x202e)}` })).toBe("/api/queues/v/%0A%E2%80%AE");
    expect(line("queue", { vhost: "v", name: "\u20ac".repeat(85) })).toBe(`/api/queues/v/${"%E2%82%AC".repeat(85)}`);
  });

  test("refuses a vhost, queue or stream named . or .., before any request", () => {
    for (const parts of [
      { vhost: "..", name: "x" },
      { vhost: "v", name: "." },
      { vhost: "v", name: ".." },
      { vhost: "." },
    ]) {
      const id = parts.name === undefined ? "queues-page" : "queue";
      let thrown: unknown;
      try {
        routeTarget(id, parts, "");
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(QueryError);
      expect((thrown as Error).message).toBe(ADDRESS_SENTENCE);
    }
  });

  test("writes the default exchange as amq.default in the exchange routes, and refuses an empty name anywhere else", () => {
    expect(line("exchange", { vhost: "/", name: "" })).toBe("/api/exchanges/%2F/amq.default");
    expect(line("exchange-bindings-source", { vhost: "/", name: "" })).toBe(
      "/api/exchanges/%2F/amq.default/bindings/source",
    );
    expect(line("exchange-bindings-destination", { vhost: "/", name: "" })).toBe(
      "/api/exchanges/%2F/amq.default/bindings/destination",
    );
    for (const [id, parts] of [
      ["queue", { vhost: "/", name: "" }],
      ["stream-tracking", { vhost: "/", name: "" }],
      ["queues-page", { vhost: "" }],
      ["exchange", { vhost: "", name: "x" }],
      ["queue", { vhost: "/" }],
    ] as const) {
      expect(() => routeTarget(id, parts, "")).toThrow(EMPTY_SENTENCE);
    }
  });

  test("puts every route under the Path prefix", () => {
    expect(line("whoami", {}, "/rabbitmq")).toBe("/rabbitmq/api/whoami");
    expect(line("queue", { vhost: "/", name: "q" }, "/a/b")).toBe("/a/b/api/queues/%2F/q");
  });

  test("an id outside the table is refused: the issue's four admin endpoints and a prototype key", () => {
    for (const id of ["definitions", "users", "permissions", "parameters", "toString"])
      expect(() => routeTarget(id as ManagementRouteId, {}, "")).toThrow(`No management route "${id}"`);
  });
});
