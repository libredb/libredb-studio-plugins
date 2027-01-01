/** What the live check captures the servers' answers to, and the tests ask for again over the captured times. */

/** The moment the messages of a capture count back from. */
export function statementsOf(now: number) {
  const iso = (ms: number): string => new Date(ms).toISOString();
  const hour = `from=${iso(now - 3_600_000)} to=${iso(now + 1_000)}`;
  const day = `from=${iso(now - 86_400_000)} to=${iso(now + 1_000)}`;
  return {
    "the newest messages": `# ${hour} limit=2\nsource:shop`,
    "odd messages": `# ${day} limit=20\nsource:odd AND NOT message:/x{50}.*/`,
    "messages of two index sets": `# ${day} limit=4\n"burst 0" OR "burst 1"`,
    "no message": `# ${day} limit=2\nsource:none`,
    "groups of a field": `# ${hour} groups=path metrics=count,avg:took_ms,card:region,max:nosuch\nsource:shop`,
    "groups of two fields": `# ${hour} groups=severity,region\nsource:shop`,
    "no group": `# ${hour} groups=path\nsource:none`,
    "figures without groups": `# ${hour} metrics=count,min:took_ms,latest:path\nsource:none`,
    "latest values of a group": `# ${hour} groups=severity metrics=latest:message,latest:streams\nsource:shop`,
    "figures by step": `# ${hour} step=30m metrics=count,max:took_ms\nsource:shop`,
    "groups by step": `# ${hour} step=30m groups=severity\nsource:shop`,
  } as const;
}
