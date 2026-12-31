# Fixtures

Everything here is written by hand, and nothing was taken from a server.

- `errors.json` is errors in the form the API states them, with numbers of the public list of SQLCODE values and with messages in words of our own, each with the kind it is told as.
- `functions.json` is the names of the functions that read, from the SQL reference of InterSystems IRIS 2026.3, held against the lists in `src/functions.ts` so a name added there needs one here.
- `statements.json` is statements in the grammar of that reference, grouped by what a read-only connection makes of them.
