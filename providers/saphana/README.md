# @libredb/provider-saphana

`@libredb/provider-saphana` is the LibreDB Studio provider for SAP HANA.
It speaks the server's own SQL protocol and needs no client software of SAP's.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/saphana.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/saphana/docs/saphana.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
SAP HANA is a trademark of SAP SE; this package is not made or endorsed by SAP.
It is released under the MIT licence.
