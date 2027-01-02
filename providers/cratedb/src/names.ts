/** A name where a statement of the package's holds one, which is only where the server takes no argument for it. */
export const asIdentifier = (name: string): string => `"${name.replaceAll('"', '""')}"`;
