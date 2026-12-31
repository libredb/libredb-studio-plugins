/** Waits until `holds` answers true, and fails after ten seconds. */
export async function until(holds: () => boolean): Promise<void> {
  const end = performance.now() + 10_000;
  while (!holds()) {
    if (performance.now() > end) throw new Error("what the test waits for did not happen");
    // oxlint-disable-next-line no-await-in-loop -- one look after another is what waiting is.
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
