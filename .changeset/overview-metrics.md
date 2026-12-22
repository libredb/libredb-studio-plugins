---
"@libredb/provider-sdk": minor
---

The overview panel can state `metrics`, at most 12 figures of the engine's own, for an engine whose state is not a database size and a table count.
Each is `{ id, label, value, unit?, status?, detail? }`: `value` a finite number or a short text, `unit` one of `count`, `per-second`, `bytes`, `percent` and `milliseconds` beside a number, and `status` one of `ok`, `warning` and `critical`.
`checkPanelAnswer` refuses a longer list, a repeated `id`, an unknown unit or status, a unit beside a text and a text past `OVERVIEW_METRIC_TEXT_MAX`, and `serve` carries the metrics.
A LibreDB Studio without this version refuses an overview that states `metrics`, so a package may state it only for a Studio released with it.
An overview without `metrics` reads as before.
