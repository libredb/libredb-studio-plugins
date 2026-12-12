---
"@libredb/provider-sdk": minor
---

A connection string's paste states exactly one reading by its shape: the schema's `connectionStringPaste` is a union of `connectionStringReaderPaste`, a named reader with the texts it claims, and `connectionStringUrlFormPaste`, a URL form with no reader and no claims.
Breaking: the generated `ConnectionStringPaste` is the union `ConnectionStringReaderPaste | ConnectionStringUrlFormPaste`, no longer an interface, so reading `reader`, `claims` or `urlForm` needs a narrowing such as `"urlForm" in paste`, and in the reader branch `claims` is required.
Breaking: `SchemaRefusalRule` loses `paste-reading-not-one`, `paste-claims-missing` and `paste-claims-with-url-form`, since the schema now refuses each of those states, as `no-variant` at the paste's pointer.
Breaking: every other fault inside a paste, such as a wrong `formats` list, an unknown key or a reader name of the wrong pattern, is now one `no-variant` at the paste's pointer instead of a refusal at its own pointer, as every other union of the manifest reads.
Breaking: `ABSENT_READINGS` loses `engines[].connection.connectionString.paste.reader`, so `AbsentReadingMember` loses that key, since a reader is required in its branch.
The schema digest `MANIFEST_SCHEMA_SHA256` changes, so a host and its validator move together.
No manifest that is valid today becomes invalid.
