---
"@libredb/provider-prometheus": patch
---

A query's answer is read series by series, and only the series its result shows are kept.

- A long range over many series, or one series of a million samples, takes a fraction of the memory it took before.
- The rows, the columns, the notices with their numbers and every refusal stay as they were.
