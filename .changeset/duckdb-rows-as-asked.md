---
"@libredb/provider-duckdb": minor
---

A result is read from DuckDB as Studio asks for its rows, so a large one takes no more memory than the page that shows it; before, every row of it was held at once.
A query that ends its text is stopped where the reading stops, and every other text still runs to its end, whatever part of its rows is read.
The databases that are open in one Studio process share one part of the server's memory: half of it less 160 MiB, or an eighth where that is more, so 96 MiB on a server of 512 MiB; before, each of them had DuckDB's own limit, 80% of the memory.
The ones at work share that part equally, an idle one gives way to them, and a statement that needs more than there is fails with DuckDB's "Out of Memory Error" and what the server gives.
A second after its last statement a database drops what it cached of its files.
A database computes with one thread for each 32 MiB of that part, and has four more for each of those to wait for files; before, DuckDB made four for each processor of the machine, for every open database.
A transaction that a text leaves open belongs to the request that sent it: other requests on the same connection wait until it is rolled back at the end of that request, where before what they sent ran inside it and was undone with it.
After a failure it cannot undo, DuckDB refuses every statement on a database until nobody has it open: the package closes such a database for all its sessions, opens it again and tells each of them once, where it stayed unusable before until the last of them was closed.
A statement can be cancelled while it waits as well, a cancel that comes before the engine has begun is no longer lost, and the agent's reads are cancelled like the editor's.
The agent's read runs only the first statement of a text again, as it did before DuckDB 2.0.
A text with a statement DuckDB cannot read is refused before any of it runs; before, the statements in front of that one had run.
