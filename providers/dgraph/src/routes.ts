/**
 * The closed table of the requests the package sends: the client takes one by its name, and nothing else forms a path
 * or a parameter. Each of them reads, but for the login, whose text is fixed here and whose values are variables.
 */
interface Route {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly params?: Readonly<Record<string, string>>;
  /** What a user without the right may not do. */
  readonly does: string;
}

/**
 * A text goes to `/query` alone, where Dgraph takes no mutation, and `ro=true` holds it to a transaction that only
 * reads. No time limit is asked for: the one the server's operator set stays.
 */
export const DGRAPH_ROUTES = Object.freeze({
  query: { method: "POST", path: "/query", params: { ro: "true" }, does: "run this query" },
  login: { method: "POST", path: "/admin", does: "sign in" },
  health: { method: "GET", path: "/health", does: "read the version of this server" },
  state: { method: "GET", path: "/state", does: "read the sizes of the predicates" },
  metrics: { method: "GET", path: "/debug/prometheus_metrics", does: "read the figures of this server" },
} satisfies Record<string, Route>);

type RouteName = keyof typeof DGRAPH_ROUTES;

/** What a request asks for. Only a query and a login say more than the name of their route. */
export type DgraphRequest =
  | { readonly route: "health" | "state" | "metrics" }
  | { readonly route: "query"; readonly text: string; /** Whether the package asks. */ readonly isOwn?: true }
  | { readonly route: "login"; readonly user: string; readonly password: string; readonly namespace: number };

const LOGIN =
  "mutation($u: String, $p: String, $n: Int) { login(userId: $u, password: $p, namespace: $n) { response { accessJWT } } }";

/** The JSON a request sends, or undefined for one that only asks. */
export function bodyOf(request: DgraphRequest): string | undefined {
  switch (request.route) {
    case "query":
      return JSON.stringify({ query: request.text });
    case "login": {
      const { user, password, namespace } = request;
      return JSON.stringify({ query: LOGIN, variables: { u: user, p: password, n: namespace } });
    }
    default:
      return undefined;
  }
}

/** How a request is sent, without what stands before its path. */
export function targetOf({ route }: DgraphRequest): {
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly params: URLSearchParams;
} {
  const { method, path, params }: Route = DGRAPH_ROUTES[route];
  return { method, path, params: new URLSearchParams(params) };
}
