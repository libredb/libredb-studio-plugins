/**
 * What an agent-mode handle keeps of a target, a rule and an alert: every URL kept to its scheme, host, port and path,
 * never its userinfo, query string or fragment; an address written with userinfo kept to its host and port; every scrape
 * parameter withheld; and the server's flags withheld whole, with the reason, before anything is sent.
 *
 * The values below are generated for each run; nothing here is a credential.
 */
import { describe, expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  PROMETHEUS_AGENT_PROJECTION,
  projectAgentTransport,
  projectRuleGroup,
  projectTarget,
  projectUrlText,
} from "../../src/agent-projection";
import type {
  PrometheusAnswer,
  PrometheusQueryData,
  PrometheusRuleGroup,
  PrometheusTarget,
  PrometheusTransport,
} from "../../src/transport";
import { PrometheusTransportError } from "../../src/transport";

const MARK = PROMETHEUS_AGENT_PROJECTION.mark;
/** A fabricated value made for this run, standing for a token a URL or a label could carry. */
const secret = randomUUID();
/** A fabricated user name made for this run. */
const user = `u${randomUUID()}`;

describe("projectUrlText", () => {
  test("keeps a URL's scheme, host, port and path, and marks what it dropped", () => {
    expect(projectUrlText(`http://localhost:9090/metrics?token=${secret}`)).toBe(
      `http://localhost:9090/metrics ${MARK}`,
    );
    expect(projectUrlText(`https://${user}:${secret}@runbooks.example.invalid/page?token=${secret}#frag`)).toBe(
      `https://runbooks.example.invalid/page ${MARK}`,
    );
    expect(projectUrlText(`http://${user}@example.invalid:8080/a/b`)).toBe(`http://example.invalid:8080/a/b ${MARK}`);
    expect(projectUrlText("http://example.invalid/page#section")).toBe(`http://example.invalid/page ${MARK}`);
    expect(projectUrlText("http://example.invalid/page?")).toBe(`http://example.invalid/page ${MARK}`);
  });

  test("leaves a URL with nothing to drop exactly as written", () => {
    expect(projectUrlText("http://localhost:9090/metrics")).toBe("http://localhost:9090/metrics");
    expect(projectUrlText("https://[::1]:9443/federate")).toBe("https://[::1]:9443/federate");
  });

  test("projects every URL inside free text, delimited by quotes, brackets and whitespace", () => {
    expect(
      projectUrlText(
        `Get "http://127.0.0.1:1/metrics?token=${secret}": dial tcp 127.0.0.1:1: connect: connection refused`,
      ),
    ).toBe(`Get "http://127.0.0.1:1/metrics ${MARK}": dial tcp 127.0.0.1:1: connect: connection refused`);
    expect(projectUrlText(`see <http://example.invalid/a?token=${secret}> or (ftp://${user}:${secret}@h/x)`)).toBe(
      `see <http://example.invalid/a ${MARK}> or (ftp://h/x) ${MARK}`,
    );
    expect(projectUrlText(`url=http://example.invalid/a?t=${secret}`)).toBe(`url=http://example.invalid/a ${MARK}`);
  });

  test("withholds a URL it cannot read whole, never a part of it", () => {
    const projected = projectUrlText(`http://${user}:${secret}%40localhost:9090/metrics`);
    expect(projected).toBe(PROMETHEUS_AGENT_PROJECTION.unreadableUrl);
    expect(projected).not.toContain(secret);
  });

  test("withholds a word whose first URL holds another address in its path, and keeps an ordinary path", () => {
    for (const word of [
      `http://a:1/x,http://${user}:${secret}@b:2/y`,
      `http://proxy:3128/http://${user}:${secret}@b:2/y`,
      `http://a:1/x,${user}:${secret}@b:2/y`,
      `http://a:1/x;https://b:2/y?token=${secret}`,
    ]) {
      expect(projectUrlText(`cannot read ${word}: refused`)).toBe(
        `cannot read ${PROMETHEUS_AGENT_PROJECTION.severalAddresses} refused`,
      );
    }
    for (const word of ["http://h/@scope/a", "http://h/a:b", "http://h/a@b:c", "http://h//a/b"]) {
      expect(projectUrlText(word)).toBe(word);
    }
  });

  test("keeps an address written with userinfo to its host and port", () => {
    expect(projectUrlText(`${user}:${secret}@localhost:9090`)).toBe(`localhost:9090 ${MARK}`);
    expect(projectUrlText(`address ${user}:${secret}@localhost:9090: too many colons in address`)).toBe(
      `address localhost:9090: ${MARK} too many colons in address`,
    );
  });

  test("drops an address's query string and fragment with its userinfo, never only the userinfo", () => {
    expect(projectUrlText(`${user}:${secret}@localhost:9100/metrics?token=${secret}`)).toBe(
      `localhost:9100/metrics ${MARK}`,
    );
    expect(projectUrlText(`${user}:${secret}@localhost:9100/metrics#${secret}`)).toBe(`localhost:9100/metrics ${MARK}`);
    expect(projectUrlText(`${user}:${secret}@localhost:9100/metrics?token=a@${secret}`)).toBe(
      `localhost:9100/metrics ${MARK}`,
    );
    expect(projectUrlText(`//${user}:${secret}@localhost/path?token=${secret}`)).toBe(`localhost/path ${MARK}`);
    // A `?` inside what reads as userinfo leaves no address that can be told from it, so nothing of it is kept.
    expect(projectUrlText(`${user}:a?${secret}@localhost`)).toBe(PROMETHEUS_AGENT_PROJECTION.unreadableUrl);
  });

  test("projects a protocol-relative URL, and leaves one with nothing to drop as written", () => {
    expect(projectUrlText(`//localhost/path?token=${secret}`)).toBe(`//localhost/path ${MARK}`);
    expect(projectUrlText(`(//${user}@localhost:9100/x#${secret})`)).toBe(`(//localhost:9100/x ${MARK}`);
    expect(projectUrlText("//localhost/path")).toBe("//localhost/path");
    expect(projectUrlText(`//[${secret}/x?token=${secret}`)).toBe(PROMETHEUS_AGENT_PROJECTION.unreadableUrl);
  });

  test("withholds a word whose :// has no scheme in front of it, and anything before a URL is projected too", () => {
    for (const word of [`://${user}:${secret}@h/x?token=${secret}`, `1://${user}:${secret}@h/x?token=${secret}`]) {
      expect(projectUrlText(`see ${word}`)).toBe(`see ${PROMETHEUS_AGENT_PROJECTION.unreadableUrl}`);
    }
    const projected = projectUrlText(`${user}:${secret}@h/http://example.invalid/a`);
    expect(projected).not.toContain(secret);
    expect(projected).not.toContain(user);
    expect(projected).toEndWith("http://example.invalid/a");
  });

  test("leaves text with no URL and no userinfo alone, an e-mail address included", () => {
    for (const text of ["", "up", "connection refused", "contact ops@example.invalid", "a :// b", "rate(x[5m])"]) {
      expect(projectUrlText(text)).toBe(text);
    }
  });

  test("leaves the engine's parse errors as they came, which the agent corrects its expression by", () => {
    for (const text of [
      "1:10: parse error: unexpected <op:@>",
      "1:4: parse error: @ modifier must be preceded by an instant vector selector or range vector selector or a subquery",
      "1:1: parse error: unexpected character: '//'",
    ]) {
      expect(projectUrlText(text)).toBe(text);
    }
    // The engine's form of its @ operator is that word alone.
    expect(projectUrlText(`<op:@${secret}>`)).toBe(`<${secret} ${MARK}>`);
  });
});

const target = (overrides: Partial<PrometheusTarget> = {}): PrometheusTarget => ({
  scrapePool: "studio-token",
  scrapeUrl: `http://localhost:9090/metrics?token=${secret}`,
  health: "down",
  lastError: `Get "http://localhost:9090/metrics?token=${secret}": context deadline exceeded`,
  lastScrape: "2026-10-31T00:00:00Z",
  lastScrapeDuration: 0.1,
  scrapeInterval: "5s",
  labels: { instance: `${user}:${secret}@localhost:9090`, job: "studio-token" },
  discoveredLabels: {
    __address__: `${user}:${secret}@localhost:9090`,
    __param_token: secret,
    __scheme__: "http",
    job: "studio-token",
  },
  ...overrides,
});

describe("projectTarget", () => {
  test("projects the scrape URL, the last error and every label, and withholds every scrape parameter", () => {
    const projected = projectTarget(target());
    expect(projected).toEqual({
      scrapePool: "studio-token",
      scrapeUrl: `http://localhost:9090/metrics ${MARK}`,
      health: "down",
      lastError: `Get "http://localhost:9090/metrics ${MARK}": context deadline exceeded`,
      lastScrape: "2026-10-31T00:00:00Z",
      lastScrapeDuration: 0.1,
      scrapeInterval: "5s",
      labels: { instance: `localhost:9090 ${MARK}`, job: "studio-token" },
      discoveredLabels: {
        __address__: `localhost:9090 ${MARK}`,
        __param_token: PROMETHEUS_AGENT_PROJECTION.scrapeParameter,
        __scheme__: "http",
        job: "studio-token",
      },
    });
    expect(JSON.stringify(projected)).not.toContain(secret);
    expect(JSON.stringify(projected)).not.toContain(user);
  });

  test("keeps a target with nothing to withhold as it was", () => {
    const clean = target({
      scrapeUrl: "http://localhost:9090/metrics",
      lastError: "",
      labels: { job: "a" },
      discoveredLabels: { __address__: "localhost:9090" },
    });
    expect(projectTarget(clean)).toEqual(clean);
  });
});

const groups = (): PrometheusRuleGroup[] => [
  {
    name: "studio-urls",
    file: "/etc/prometheus/rules/a.yml",
    interval: 5,
    limit: 0,
    evaluationTime: 0,
    lastEvaluation: "2026-10-31T00:00:00Z",
    rules: [
      {
        kind: "recording",
        name: "job:up:sum",
        query: `sum by (job) (up{url="http://example.invalid/?t=${secret}"})`,
        labels: { source: `http://${user}:${secret}@example.invalid/x` },
        health: "err",
        lastError: `bad http://example.invalid/?token=${secret}`,
        evaluationTime: 0,
        lastEvaluation: "2026-10-31T00:00:00Z",
      },
      {
        kind: "alerting",
        name: "StudioFiring",
        query: "vector(1)",
        labels: { link: `http://example.invalid/x?token=${secret}` },
        health: "ok",
        lastError: "",
        evaluationTime: 0,
        lastEvaluation: "2026-10-31T00:00:00Z",
        duration: 0,
        keepFiringFor: 0,
        annotations: { runbook_url: `https://${user}:${secret}@runbooks.example.invalid/p?token=${secret}` },
        state: "firing",
        alerts: [
          {
            labels: { alertname: "StudioFiring", link: `http://example.invalid/x?token=${secret}` },
            annotations: { summary: `see http://example.invalid/a?token=${secret} for more` },
            state: "firing",
            activeAt: "2026-10-31T00:00:00Z",
            value: "1e+00",
          },
        ],
      },
    ],
  },
];

describe("projectRuleGroup", () => {
  test("projects every URL a rule, its labels and annotations, and its alerts carry, and keeps the names", () => {
    const projected = groups().map(projectRuleGroup);
    const text = JSON.stringify(projected);
    expect(text).not.toContain(secret);
    expect(text).not.toContain(user);
    const [recording, alerting] = projected[0].rules;
    expect(projected[0].name).toBe("studio-urls");
    expect(projected[0].file).toBe("/etc/prometheus/rules/a.yml");
    expect(recording.name).toBe("job:up:sum");
    expect(recording.query).toBe(`sum by (job) (up{url="http://example.invalid/ ${MARK}"})`);
    expect(recording.labels).toEqual({ source: `http://example.invalid/x ${MARK}` });
    expect(recording.lastError).toBe(`bad http://example.invalid/ ${MARK}`);
    if (alerting.kind !== "alerting") throw new Error("expected the alerting rule");
    expect(alerting.annotations).toEqual({ runbook_url: `https://runbooks.example.invalid/p ${MARK}` });
    expect(alerting.alerts[0].annotations).toEqual({ summary: `see http://example.invalid/a ${MARK} for more` });
    expect(alerting.alerts[0].labels.alertname).toBe("StudioFiring");
    expect(alerting.alerts[0].value).toBe("1e+00");
  });
});

function fakeTransport(): PrometheusTransport {
  return {
    query: mock(() =>
      Promise.resolve({ value: { shape: "vector", series: [] }, notices: [], truncatedByServer: false }),
    ),
    metricNames: mock(() => Promise.resolve({ items: ["up"], truncatedByServer: false })),
    labelNames: mock(() => Promise.resolve(["job"])),
    seriesLabels: mock(() => Promise.resolve({ items: [{ job: "a" }], truncatedByServer: false })),
    metadata: mock(() => Promise.resolve([])),
    rules: mock(() => Promise.resolve({ items: groups() })),
    scrapePools: mock(() => Promise.resolve(["studio-token"])),
    targets: mock(() => Promise.resolve({ items: [target()] })),
    health: mock(() => Promise.resolve({ probes: [] })),
    buildInfo: mock(() => Promise.resolve({ version: "3.13.3" })),
    runtimeInfo: mock(() => Promise.resolve({ startTime: "a", serverTime: "b", storageRetention: "15d" })),
    flags: mock(() => Promise.resolve({ "config.file": "/etc/prometheus/prometheus.yml" })),
    tsdbStatus: mock(() => Promise.resolve({ seriesByMetric: [], valuesByLabel: [] })),
  } as PrometheusTransport;
}

describe("projectAgentTransport", () => {
  test("projects targets and rules on every read, filtered or not", async () => {
    const inner = fakeTransport();
    const projected = projectAgentTransport(inner);
    expect(JSON.stringify(await projected.targets())).not.toContain(secret);
    expect(JSON.stringify(await projected.targets("studio-token"))).not.toContain(secret);
    expect(inner.targets).toHaveBeenLastCalledWith("studio-token");
    const filter = { group: "studio-urls", file: "/etc/prometheus/rules/a.yml", ruleName: "StudioFiring" };
    expect(JSON.stringify(await projected.rules(filter))).not.toContain(secret);
    expect(inner.rules).toHaveBeenLastCalledWith(filter);
    expect(JSON.stringify(await projected.rules())).not.toContain(secret);
  });

  test("keeps the mark of a list the server called partial, and adds none to a whole one", async () => {
    const marked = projectAgentTransport({
      ...fakeTransport(),
      rules: () => Promise.resolve({ items: groups(), partial: true }),
      targets: () => Promise.resolve({ items: [target()], partial: true }),
    });
    expect((await marked.rules()).partial).toBe(true);
    expect((await marked.targets()).partial).toBe(true);
    const whole = projectAgentTransport(fakeTransport());
    expect(await whole.rules()).not.toHaveProperty("partial");
    expect(await whole.targets()).not.toHaveProperty("partial");
  });

  test("projects every label of a vector or a matrix answer, and keeps its samples and notices", async () => {
    const series = {
      labels: { __name__: "up", instance: `${user}:${secret}@localhost:9090`, link: `http://h/x?token=${secret}` },
      samples: [{ at: 1, value: "1" }],
      histograms: [],
    };
    const notices = [{ level: "warning" as const, message: "kept" }];
    const answerOf = (value: PrometheusQueryData): Promise<PrometheusAnswer<PrometheusQueryData>> => {
      const inner = fakeTransport();
      inner.query = mock(() => Promise.resolve({ value, notices, truncatedByServer: true }));
      return projectAgentTransport(inner).query("up", { timeoutMs: 1000, seriesLimit: 10 });
    };
    const [vector, matrix, scalar] = await Promise.all([
      answerOf({ shape: "vector", series: [series] }),
      answerOf({ shape: "matrix", series: [series] }),
      answerOf({ shape: "scalar", sample: { at: 1, value: "2" } }),
    ]);
    const projected = {
      labels: { __name__: "up", instance: `localhost:9090 ${MARK}`, link: `http://h/x ${MARK}` },
      samples: [{ at: 1, value: "1" }],
      histograms: [],
    };
    const left = { count: 1, points: 1, labelNames: ["link"] };
    const { value } = await answerOf({
      shape: "matrix",
      series: [],
      left: { ...left, sharedLabels: { link: series.labels.link } },
    });
    expect(value).toEqual({
      shape: "matrix",
      series: [],
      left: { ...left, sharedLabels: { link: projected.labels.link } },
    });
    expect(vector).toEqual({ value: { shape: "vector", series: [projected] }, notices, truncatedByServer: true });
    expect(matrix).toEqual({ value: { shape: "matrix", series: [projected] }, notices, truncatedByServer: true });
    expect(scalar).toEqual({
      value: { shape: "scalar", sample: { at: 1, value: "2" } },
      notices,
      truncatedByServer: true,
    });
  });

  /** A sentence that quotes two addresses, with a user name, a password and a query string in them. */
  const quoting = `no answer from http://${user}:${secret}@host:9090/a?b=c and "http://${user}@host:9090/d"`;
  const quoted = `no answer from http://host:9090/a ${MARK} and "http://host:9090/d ${MARK}"`;

  test("projects every notice of an answer, whatever its shape", async () => {
    for (const value of [
      { shape: "vector", series: [] },
      { shape: "scalar", sample: { at: 1, value: "2" } },
    ] satisfies PrometheusQueryData[]) {
      const inner = fakeTransport();
      const notices = [{ level: "warning" as const, message: quoting }];
      inner.query = mock(() => Promise.resolve({ value, notices, truncatedByServer: false }));
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other.
      const answer = await projectAgentTransport(inner).query("up", { timeoutMs: 1000, seriesLimit: 10 });
      expect(answer.notices).toEqual([{ level: "warning", message: quoted }]);
    }
  });

  test("projects the sentence of every read's refusal, keeps its category and detail, and no other error", async () => {
    const window = { startSeconds: 1, endSeconds: 2 };
    const reads: Readonly<Record<string, (transport: PrometheusTransport) => Promise<unknown>>> = {
      query: (transport) => transport.query("up", { timeoutMs: 1000, seriesLimit: 10 }),
      metricNames: (transport) => transport.metricNames(window, 1),
      labelNames: (transport) => transport.labelNames("up", window),
      seriesLabels: (transport) => transport.seriesLabels("up", window, 1),
      metadata: (transport) => transport.metadata("up"),
      rules: (transport) => transport.rules(),
      scrapePools: (transport) => transport.scrapePools(),
      targets: (transport) => transport.targets(),
      health: (transport) => transport.health(),
      buildInfo: (transport) => transport.buildInfo(),
      runtimeInfo: (transport) => transport.runtimeInfo(),
      tsdbStatus: (transport) => transport.tsdbStatus(50),
    };
    // The flags are refused before anything is sent, so no sentence of the server is in that refusal.
    expect([...Object.keys(reads), "flags"].sort()).toEqual(Object.keys(fakeTransport()).sort());
    const failing = (failure: Error) =>
      Object.fromEntries(
        Object.keys(reads).map((name) => [name, () => Promise.reject(failure)]),
      ) as unknown as PrometheusTransport;
    const other = new Error(quoting);
    for (const [name, read] of Object.entries(reads)) {
      const refused = failing(new PrometheusTransportError("execution", quoting, { status: 422 }));
      // oxlint-disable-next-line no-await-in-loop -- one read after the other.
      const error = await read(projectAgentTransport(refused)).catch((caught: unknown) => caught);
      expect(error, name).toBeInstanceOf(PrometheusTransportError);
      expect(error, name).toMatchObject({ category: "execution", message: quoted, detail: { status: 422 } });
      // oxlint-disable-next-line no-await-in-loop -- one read after the other.
      await expect(read(projectAgentTransport(failing(other))), name).rejects.toBe(other);
    }
  });

  test("withholds the flags with the reason and never asks the server for them", async () => {
    const inner = fakeTransport();
    const projected = projectAgentTransport(inner);
    const refusal = projected.flags();
    const error = await refusal.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PrometheusTransportError);
    expect((error as PrometheusTransportError).category).toBe("withheld");
    expect((error as PrometheusTransportError).message).toBe(PROMETHEUS_AGENT_PROJECTION.flags);
    expect(inner.flags).not.toHaveBeenCalled();
  });

  test("passes every other read through unchanged", async () => {
    const inner = fakeTransport();
    const projected = projectAgentTransport(inner);
    const options = { timeoutMs: 1000, seriesLimit: 10 };
    await projected.query("up", options);
    expect(inner.query).toHaveBeenCalledWith("up", options);
    const window = { startSeconds: 1, endSeconds: 2 };
    expect((await projected.metricNames(window, 5)).items).toEqual(["up"]);
    expect(inner.metricNames).toHaveBeenCalledWith(window, 5);
    expect(await projected.labelNames("up", window)).toEqual(["job"]);
    expect((await projected.seriesLabels("up", window, 3)).items).toEqual([{ job: "a" }]);
    expect(await projected.metadata("up")).toEqual([]);
    expect(await projected.scrapePools()).toEqual(["studio-token"]);
    expect(await projected.health()).toEqual({ probes: [] });
    expect(await projected.buildInfo()).toEqual({ version: "3.13.3" });
    expect((await projected.runtimeInfo()).storageRetention).toBe("15d");
    expect(await projected.tsdbStatus(50)).toEqual({ seriesByMetric: [], valuesByLabel: [] });
    expect(inner.tsdbStatus).toHaveBeenCalledWith(50);
  });

  test("the reasons name what is withheld and why", () => {
    expect(PROMETHEUS_AGENT_PROJECTION.flags).toContain("command-line flags");
    expect(PROMETHEUS_AGENT_PROJECTION.flags).toContain("file paths, listen addresses, URLs and local configuration");
    expect(PROMETHEUS_AGENT_PROJECTION.urls).toContain("scheme, host, port and path");
    expect(PROMETHEUS_AGENT_PROJECTION.urls).toContain("token");
  });
});
