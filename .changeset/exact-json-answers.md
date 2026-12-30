---
"@libredb/provider-sdk": minor
---

`@libredb/provider-sdk/values` reads the JSON text of an answer that a package has whole.

- `jsonSize` counts its values, members and lists before it is parsed, up to the bounds the package gives.
- `parseExact` parses it with each number that a double would change kept as its literal (`RawNumber`), in the memory and the time of `JSON.parse` where there is none.
- `numbersAsTexts` shows such a value with those numbers as the texts of their digits.
