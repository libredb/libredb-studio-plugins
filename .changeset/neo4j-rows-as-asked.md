---
"@libredb/provider-neo4j": minor
---

A result is read from Neo4j as Studio asks for its rows, so a large one takes no more memory than the page that shows it; before, every row of it was held at once.
A record that is known to take more than 1 MiB is announced to Studio before the rest of it is read, so that room for its row is made first.
A value too large to show, such as a list of millions of numbers, is dropped as it comes, where before it was built in memory to be measured; its text then says `more than` the size its JSON takes at the least.
A path that visits a node many times is measured without its text, which took hundreds of megabytes before for a node of one.
A row that is too large for a page of 32 MiB is answered with its largest values replaced by their sizes, where it failed before, and so is a row of more than 2,000,000 values.
A result of more than 10,000 columns is refused.
A run can be cancelled until its last row was read.
A connection to one server now holds up to 20 Bolt connections, 4 before, since a result whose rows wait keeps its own.
The tree, the monitoring panels and an agent's statement need their result whole, and fail with a sentence when it is larger than 32 MiB.
