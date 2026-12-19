---
"@libredb/provider-sdk": minor
---

A result source can state `jsonTexts`, the engine's own text of each cell whose JSON document holds a number the parse changed: an iterable of `{ row, column, text }`, row by row, both places counted from 0.
Studio walks it at most once, after the rows and no further than the first text past the page, so a source may make each text as it is asked for.
The cell stays the parsed document, so a LibreDB Studio that does not read the texts answers the result as before.
`checkExecuteAnswer` refuses a first result's `jsonTexts` that cannot be walked, and `serve` carries the texts.
`parseChangesNumber(text)` in `@libredb/provider-sdk/values` answers whether `JSON.parse(quoteUnsafeIntegers(text))` changes a number: an integer past the safe range becomes its digits in a string, and a number whose digits a double does not keep, such as `0.33333333333333333333` or `1e400`, is rounded or lost.
A number only written another way, such as `19.90` or `1e2`, is not changed.
`doubleKeepsDigits(decimal)` answers whether a double keeps every digit of one decimal.
