---
"@libredb/provider-sdk": minor
---

Three tool names are reserved for Studio's agent: `search_schema`, `describe_tables` and `read_result`, in the new export `AGENT_RESERVED_TOOL_NAMES` of `@libredb/provider-sdk/manifest`.
The manifest validator refuses a curated reading whose tool takes one of them (`agent-reading-tool-studio`), and a rule, description or notice that the validator reads for tool names and that names one (`agent-tool-not-offered`), unless it is written as an absence, such as "there is no search_schema".
A name in the list is no claim that Studio defines the tool yet, and `AGENT_TOOL_NAMES`, `AGENT_STUDIO_TOOL_NAMES` and `AGENT_WORKFLOW_TOOLS` are unchanged.
The schema's descriptions of a reading's tool and of the ungrounded planning sentences say so too, so the schema digest `MANIFEST_SCHEMA_SHA256` changes, and a host and its validator move together.
