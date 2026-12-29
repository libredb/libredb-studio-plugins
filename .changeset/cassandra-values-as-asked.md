---
"@libredb/provider-cassandra": patch
---

A large result takes less memory while it waits and while it is read.

- A page of a result is held as the bytes the server sent, and its rows are made into values only as Studio takes them.
- A row with more than 250,000 items in its lists, sets, maps, tuples, vectors and user-defined types shows them as their JSON text, and a warning names the columns.
- A map or a user-defined type shows an entry or a field named `__proto__`, which was left out.
- After an answer with a value that cannot be read, the connection answers the next statement.
- A statement with a column named `group` and no `GROUP BY` is no longer read in the larger pages of one that groups its rows.
- The assistant's reads of many people at once keep the values of one answer at a time, and an answer past the byte budget is read no further than that.
  Such a read counts a row of too many items by its text too, so one close to the budget may be refused.
