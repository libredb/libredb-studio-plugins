/** What is sent for an address somebody else wrote. The links are those of the servers the package was run against. */
import { describe, expect, test } from "bun:test";
import { nextRequest, pastedRest } from "../../src/links";

const OUT = "The server's link to the next page leads out of the base path, so it is not followed. Check Base path.";
const of = (kind: string, ...filters: readonly string[]) => ({ kind, filters });
const at = (basePath: string, stated?: string) => ({ basePath, address: `https://fhir.test:443${basePath}`, stated });

describe("a link to the next page", () => {
  test("is taken as what stands behind the base path, whatever host it names", () => {
    const page = "_getpages=1f0c-9&_getpagesoffset=10&_count=10&_pretty=true&_bundletype=searchset";
    expect(nextRequest(`http://10.0.0.9:8080/fhir?${page}`, at("/fhir"), of("Patient", "name"))).toEqual({
      route: "page",
      rest: "",
      query: page,
    });
    expect(
      nextRequest("http://localhost:8080/fhir/Observation/__page/DAACqkMl", at("/fhir"), of("Observation", "code")),
    ).toEqual({
      route: "page",
      rest: "/Observation/__page/DAACqkMl",
      query: "",
    });
    expect(nextRequest("http://localhost/fhir/Patient/p1/_history?_count=50&t=7", at("/fhir"), undefined)).toEqual({
      route: "page",
      rest: "/Patient/p1/_history",
      query: "_count=50&t=7",
    });
  });

  test("that repeats the search goes out as a form, so its values stand in no address", () => {
    const link =
      "http://medplum.example.test/fhir/R4/Observation?_count=10&_offset=10&code=http%3A%2F%2Floinc.org%7C8867-4";
    const form = "_count=10&_offset=10&code=http%3A%2F%2Floinc.org%7C8867-4";
    for (const place of ["?", "/?", "/_search?", "/_search/?"]) {
      expect(nextRequest(link.replace("?", place), at("/fhir/R4"), of("Observation", "code"))).toEqual({
        route: "search",
        kind: "Observation",
        form,
      });
    }
    // One of another kind is no form of this search.
    expect(nextRequest(link, at("/fhir/R4"), of("Patient", "name")).route).toBe("page");
  });

  test.each(["", "/", "/Observation", "/Observation/", "/Patient/page"])(
    "that repeats a filter of the search behind %j is not followed, and its value not told",
    (place) => {
      const link = `http://fhir.test/fhir${place}?_page=2&family%3Aexact=Testa`;
      const next = () => nextRequest(link, at("/fhir"), of("Patient", "gender", "family:exact"));
      expect(next).toThrow("The server's link to the next page holds a filter of this search in an address");
      expect(next).not.toThrow("Testa");
    },
  );

  test("may stand behind the path of the address the server states as its own", () => {
    const stated = at("/proxy/fhir", "http://inner.test/fhir/R4/");
    const page = { route: "page", rest: "/x", query: "" } as const;
    expect(nextRequest("http://inner.test/fhir/R4/x", stated, of("Patient"))).toEqual(page);
    expect(nextRequest("http://inner.test/proxy/fhir/x", stated, of("Patient"))).toEqual(page);
    expect(nextRequest("http://inner.test/fhir/x", at("", "http://inner.test/fhir"), of("Patient"))).toEqual(page);
  });

  test("has its query written as every server reads it", () => {
    expect(nextRequest("/fhir?a=b*c (d)'!&e&f=x+y", at("/fhir"), of("Patient")).query).toBe(
      "a=b%2Ac%20%28d%29%27%21&e=&f=x%20y",
    );
  });

  test.each([
    "http://fhir.test/other/Patient",
    "http://fhir.test/fhirx?a=1",
    "http://fhir.test/fhir/../admin",
    "http://fhir.test/fhir/./x",
    "http://fhir.test/fhir/..",
    "http://fhir.test/fhir/%2e%2e/admin",
    "http://fhir.test/fhir/%2E%2E%2Fadmin",
    "http://fhir.test/fhir/a%2Fb",
    "http://fhir.test/fhir/a%5Cb",
    "http://fhir.test/fhir/a\\b",
    "http://fhir.test/fhir/$export",
    "http://fhir.test/fhir/Patient/$everything?x=1",
    "http://fhir.test/fhir/%24export",
    "http://fhir.test/fhir//evil.test/x",
    "http://fhir.test/fhir/a b",
    "http://fhir.test/fhir?a=1#b",
    "http://fhir.test/fhir?a=1\n",
    "http://fhir.test",
    "Patient?a=1",
    "",
  ])("%s is not followed", (link) => {
    expect(() => nextRequest(link, at("/fhir"), of("Patient"))).toThrow(OUT);
  });

  test("is sent up to 8,192 characters in an address and up to 1 MiB as a form, and a longer one says so", () => {
    const LONG = "The server's link to the next page is too long to be sent, so it is not followed.";
    const link = (place: string, length: number) => `http://fhir.test/fhir${place}?a=${"x".repeat(length)}`;
    expect(nextRequest(link("", 8_189), at("/fhir"), of("Patient")).query).toHaveLength(8_191);
    expect(() => nextRequest(link("", 8_190), at("/fhir"), of("Patient"))).toThrow(LONG);
    expect(nextRequest(link("/Patient", 1_000_000), at("/fhir"), of("Patient")).form).toHaveLength(1_000_002);
    expect(() => nextRequest(link("/Patient", 1_048_576), at("/fhir"), of("Patient"))).toThrow(LONG);
  });
});

describe("a whole address in the editor", () => {
  test("loses the connection's own, in any spelling of it, or the one the server states", () => {
    const own = at("/fhir", "http://inner.test:8080/fhir/R4/");
    expect(pastedRest("https://fhir.test/fhir/Patient?name=x", own)).toBe("/Patient?name=x");
    expect(pastedRest("HTTPS://FHIR.test:443/fhir/Patient/1", own)).toBe("/Patient/1");
    expect(pastedRest("http://inner.test:8080/fhir/R4/Patient", own)).toBe("/Patient");
  });

  test.each([
    "https://other.test/fhir/Patient",
    "http://fhir.test/fhir/Patient",
    "https://fhir.test:444/fhir/Patient",
    "https://fhir.test/other/Patient",
    "https://fhir.test/fhirs/Patient",
    "https://user@fhir.test/fhir/Patient",
    "https://[/fhir/Patient",
  ])("%s is refused and not repeated", (address) => {
    const read = () => pastedRest(address, at("/fhir"));
    expect(read).toThrow("This address is not the one of this connection.");
    expect(read).not.toThrow(address);
  });
});
