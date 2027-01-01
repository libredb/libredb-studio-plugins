# @libredb/provider-ldap

`@libredb/provider-ldap` is the LibreDB Studio provider for LDAP.
It lists the entries of a directory level by level, shows the schema of the server, and searches with one line of `ldapsearch`.
It only reads, and it leaves out the attributes that hold passwords, their hashes and private keys.
It has been run against OpenLDAP 2.4.57 and 2.6.15, 389 Directory Server 3.1.2 and Samba AD 4.23.15.
[LibreDB Studio](https://github.com/libredb/libredb-studio) lists the packages it ships in its [bundled set](https://github.com/libredb/libredb-studio/blob/main/distribution/bundled/package.json); where this one is not on it, an operator installs it in a providers directory, as the SDK's guide describes.
The package's own document is [docs/ldap.md](https://github.com/libredb/libredb-studio-plugins/blob/main/providers/ldap/docs/ldap.md).
It is written against the LibreDB provider SDK, [`@libredb/provider-sdk`](https://github.com/libredb/libredb-studio-plugins/tree/main/sdk).
It is released under the MIT licence.
