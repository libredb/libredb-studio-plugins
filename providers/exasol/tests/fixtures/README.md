# Fixtures

Everything here is written by hand, and nothing was taken from a server.

- `errors.json` is failures in the form the server's documentation gives them, about names and values made up here, each with what a sentence of the package repeats of it, and the codes with what each is told as.
- `functions.json` is the names of the functions a read-only connection may call, from the SQL reference of Exasol, held against the lists in `src/functions.ts` so a name added there needs one here.
- `statements.json` is statements in the grammar of that reference: reads that are sent, and calls that are not, each with the name it calls.
