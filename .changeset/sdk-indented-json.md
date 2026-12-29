---
"@libredb/provider-sdk": minor
---

`indentedJson` in `@libredb/provider-sdk/calls` writes a value as the JSON text of a source part: indented by two where that stays within the bound of a source text, or within a bound that is given, and on one line where it would not.
The length is counted before anything is indented, so a small value that is nested deeply takes no memory for an indentation nobody is shown.
