---
"@libredb/provider-sdk": minor
"@libredb/provider-kubernetes": minor
---

A manifest's row action states `activates` only as true, and leaves it out where activating a row opens the object's source, which is what most row actions do.
A manifest that states it as false is refused as `default-stated`, and SDK 0.7.0 or older refuses one that leaves it out as `missing-key`, so a host takes this SDK release and this Kubernetes release together.
A composed object model still states it for each action, as true or false.
Breaking: `KindRowAction` has `activates` as true or absent, no longer a boolean, so code that is handed a composed model's action takes `ComposedRowAction`, which `@libredb/provider-sdk/manifest` now exports.
