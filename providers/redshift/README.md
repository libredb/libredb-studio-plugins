# @libredb/provider-redshift

This package has not been run against Amazon Redshift yet.
`@libredb/provider-redshift` is the LibreDB Studio provider for Amazon Redshift.
It connects to provisioned clusters and to Redshift Serverless.
It speaks the server's wire protocol itself and needs no driver and no AWS SDK.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
It takes a Studio release after 2.8.0: Studio 2.8.0 refuses the package's manifest when it starts, offers no Redshift, and says why in its log alone.
The package's own document is [docs/redshift.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/redshift/docs/redshift.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
Amazon Redshift is a trademark of Amazon.com, Inc. or its affiliates; this package is not made or endorsed by Amazon.
It is released under the MIT licence.
