---
"@libredb/provider-sdk": minor
"@libredb/provider-kubernetes": patch
---

A manifest's row action states `activates` only as true, and leaves it out where activating a row opens the object's source, which is what most row actions do.
A manifest that states it as false is refused as `default-stated`, so a package built for an earlier SDK drops the member.
A composed object model still states it for each action, as true or false.
