---
"@libredb/provider-sdk": minor
---

A manifest may say where the server looks a login up, for an engine that looks it up in one database: the optional `connection.dialog.loginContainer` names the field that holds that database, and the one used where nothing names it.
A host that fills the container field from the server's list writes that database into the empty field, so a chosen name leaves the login where it was.
The validator refuses the member beside no container field, beside a server level, and on a field whose value the dialog does not always show.
A host whose SDK is older than this one refuses a manifest that states the member.
The manifest schema changes, so the schema digest `MANIFEST_SCHEMA_SHA256` changes, and a host and its validator move together.
