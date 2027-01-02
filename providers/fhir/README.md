# @libredb/provider-fhir

`@libredb/provider-fhir` is the LibreDB Studio provider for FHIR server.
It reads the records of a server that speaks HL7 FHIR: searches in the standard's own form, single records and their versions, and it writes nothing.
HL7® and FHIR® are registered trademarks of Health Level Seven International, and their use does not constitute endorsement by HL7.
It has been run against HAPI FHIR 9.0.0, Blaze 1.14.1 and Medplum 5.3.1.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/fhir.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/fhir/docs/fhir.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
