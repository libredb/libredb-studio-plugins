/** A superuser's own requests for the live check: it makes topics and reads their state beside the package. */
const JSON_BODY = { "content-type": "application/json" };

// oxlint-disable-next-line typescript/no-explicit-any -- the server's answers are read as they are.
type Loose = any;

export function adminOf(port: number, token?: string) {
  const headers: Record<string, string> = token === undefined ? {} : { authorization: `Bearer ${token}` };

  async function ask(method: string, where: string, body?: unknown): Promise<Loose> {
    const answer = await fetch(`http://127.0.0.1:${port}${where}`, {
      method,
      redirect: "manual",
      headers: { ...headers, ...(body === undefined ? {} : JSON_BODY) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await answer.text();
    if (!answer.ok) throw new Error(`${method} ${where} was answered ${answer.status}: ${text.slice(0, 200)}`);
    return text === "" ? undefined : text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text;
  }
  const admin = (method: string, where: string, body?: unknown) => ask(method, `/admin/v2/${where}`, body);

  /** The ledgers of a topic, which its metadata tells without opening it. */
  async function ledgersOf(topic: string): Promise<readonly number[]> {
    const { ledgers } = await admin("GET", `persistent/${topic}/internal-info`);
    return ledgers.map(({ ledgerId }: Loose) => ledgerId);
  }
  const unload = (topic: string) => admin("PUT", `persistent/${topic}/unload`);

  return {
    admin,
    ledgersOf,
    unload,
    /** Stores `values` one by one, and answers the id of the first. */
    async publish(topic: string, values: readonly string[]): Promise<string> {
      const messages = values.map((payload) => ({ payload }));
      const { messagePublishResults } = await ask("POST", `/topics/persistent/${topic}`, {
        producerName: "live",
        messages,
      });
      return messagePublishResults[0].messageId.split(":").slice(0, 2).join(":");
    },
    subscribe: (topic: string, name: string) =>
      admin("PUT", `persistent/${topic}/subscription/${name}`, { ledgerId: -1, entryId: -1, partitionIndex: -1 }),
    /** How much is stored in a topic, and how far each subscription has come. This opens it. */
    async storedIn(topic: string): Promise<string> {
      const { numberOfEntries, totalSize, cursors } = await admin("GET", `persistent/${topic}/internalStats`);
      // The broker reads a topic with transactions itself as it opens it, by a cursor of its own that it does not store.
      const kept = Object.entries(cursors).filter(([name]) => name !== "transaction-buffer-sub");
      const marks = kept.map(([name, cursor]) => [name, (cursor as Loose).markDeletePosition]);
      return JSON.stringify([topic, numberOfEntries, totalSize, marks]);
    },
    /** Closes the topics, and waits until each is. */
    async close(topics: readonly string[]): Promise<void> {
      await Promise.all(topics.map(unload));
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    },
  };
}
