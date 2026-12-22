---
"@libredb/provider-s3": minor
---

An object opens on its content: the preview comes first, and the metadata is the last part.
A text preview is coloured by the key's extension: YAML, XML and SVG, HTML, CSS, JavaScript, TypeScript, shell, SQL, Markdown, INI, Python, HCL and Dockerfile.
A PNG, JPEG, GIF, WebP or AVIF image says its type and size in place of a hex dump, and `preview --format hex` still shows its bytes.
The extension decides before the stored Content-Type does, so a YAML file stored as `application/json` is shown as YAML.
A key with such an extension that was stored as CSV, TSV or NDJSON is shown as text, and the console's `preview` gives its rows with `--format`.
