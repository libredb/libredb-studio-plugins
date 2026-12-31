/** Waits until `holds` answers true, and fails after `most` milliseconds. */
export async function until(holds: () => boolean, most = 10_000): Promise<void> {
  const end = performance.now() + most;
  while (!holds()) {
    if (performance.now() > end) throw new Error("what the test waits for did not happen");
    // oxlint-disable-next-line no-await-in-loop -- one look after another is what waiting is.
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
