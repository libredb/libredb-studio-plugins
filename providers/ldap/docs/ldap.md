# LDAP

`@libredb/provider-ldap` shows the entries and the schema of an LDAP directory, and searches it with one line of `ldapsearch`.
It speaks LDAP version 3 itself and needs nothing installed beside it.
It only reads: it has no request that adds, changes, renames or deletes an entry.
It has been run against OpenLDAP 2.4.57 and 2.6.15, 389 Directory Server 3.1.2 and Samba AD 4.23.15 as a domain controller.
Microsoft's Active Directory was not measured.

## Connection fields

| Key | What it does |
|---|---|
| `host` | One server, without `ldap://`, without a list and without a path. |
| `port` | Default `389`, also for StartTLS. TLS with the connection is usually on `636`. |
| `user`, `password` | The name of the sign-in, such as `uid=reader,ou=people,dc=example,dc=test`, or `reader@example.test` on a domain controller. |
| `database` | Base DN: where a command without `-b` searches. Empty for the server's own. |
| `signIn` | `simple`, the default, `certificate` or `anonymous`. |
| `tlsStart` | `connect`, the default, or `starttls`. Used with an SSL mode alone. |
| `allowInsecureAuth` | Sends the password without TLS to a host that is not this machine. |

Namespaces and a TLS server name are refused, since LDAP has none or the package derives it.

- **Simple** needs a user and a password.
  A user without a password is refused before anything is sent, since RFC 4513 lets a server take that for a success without a sign-in.
- **Certificate** signs in with the client certificate of the SSL settings (SASL EXTERNAL).
  Test Connection says what the server knows it as.
- **Anonymous** sends no sign-in.
  Many servers show an anonymous reader only their own description.
- **StartTLS** begins on the plain port.
  Where the server refuses it, the connection ends and the password is not sent.

A password goes without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.

A server may lock an account after some wrong passwords.
A refused password is not sent to the same server for the same user again for 10 minutes, whatever opens the connection, and the answer says how long that still is.
After each further refusal of the same password the wait is three times as long, up to a day, so that a server whose count goes back with time can do so while a connection stays open in Studio.
A server whose count never goes back can still lock the account, later: correct or remove a connection whose password is wrong.
Another password or another user is sent at once, and so is a password where a domain controller says that the account is locked, disabled or expired, or that its password has to be changed.
This is kept in the memory of the process alone, as what scrypt makes of the password and not as the password, so a restart of Studio ends it.

## What it supports

- The Keys panel: the server's naming contexts, then one level at a time in the order of the names.
  What is typed behind the last `/` is the start of a name, such as `uid=ab`.
  A `/` within a name is written `\2f`.
  Where the server does not say whether an entry has others below it, a folder may turn out to be empty.
- The source of an entry as LDIF, with its operational attributes.
- The object classes and the attribute types of the server's schema, with the columns of a class and each definition as the server wrote it.
- The editor: one line of `ldapsearch`, below.
- An overview with the server's version, its naming contexts and the round trip, and with its connections and operations where the sign-in may read `cn=Monitor`.
- Agent mode and MCP are closed, since an entry is a person's data.

## The command

```bash
ldapsearch
ldapsearch '(uid=ab*)'
ldapsearch '(&(objectClass=person)(!(mail=*)))' cn uid
ldapsearch -b 'ou=people,dc=example,dc=test' -s one '(objectClass=*)' cn mail
ldapsearch -z 20 '(memberOf=cn=admins,ou=groups,dc=example,dc=test)' 1.1
ldapsearch -b 'uid=ada,ou=people,dc=example,dc=test' -s base '*' '+'
ldapsearch -b '' -s base '*' '+'
```

| Option | What it does |
|---|---|
| `-b <dn>` | The entry the search starts at. |
| `-s base`, `one` or `sub` | This entry, the entries directly below it, or all below it with itself. Default `sub`. |
| `-z <number>` | The most entries of the answer, up to 1,000,000. |
| `-l <seconds>` | The most seconds the server may take, up to 60. |
| `-M` | Shows a referral as the entry it is. |

- Options stand before the filter, and the attributes behind it, as in the tool.
  A filter with spaces or parentheses stands between quotes.
- Without attributes, or with `*`, every attribute that is not operational comes; `+` asks for the operational ones, and `1.1` for the names alone.
- `-x`, `-LLL`, `-v`, `-Q`, `-P 3`, `-a never`, `-E pr=...` and `-o ldif-wrap=...` are taken and change nothing, so a line can be pasted.
- `-H`, `-h`, `-p`, `-D`, `-w`, `-W`, `-Z` and the other options of the address and the sign-in are refused, since these are the connection's.
  The refusal repeats nothing of what stands behind them.
- Without `-b` the search starts at the Base DN of the connection, then at the server's default naming context, then at its only one.
  A server with several wants a `-b`, and the message names them.
- A filter may have 64 levels and 1,000 parts.
- The entries come in the order of the server, and the grid sorts what it shows.

## What is never shown

Attributes that hold passwords, hashes of passwords, private keys and secrets of other systems are never shown, whatever the sign-in may read.

- The package has a list of such attributes by name and by number, among them `userPassword`, `authPassword`, `pwdHistory`, `krbPrincipalKey`, `sambaNTPassword`, `unicodePwd`, `supplementalCredentials`, `msDS-ManagedPassword` and the passwords of local administrators.
  An attribute whose name ends in `password`, `passwd`, `pwd`, `secret`, `credentials` or `privatekey` is closed as well.
- A command that names one, or a filter that compares with one, is refused before anything is sent.
- A value written like a hash, such as `{SSHA}...`, is shown as withheld in any other attribute.
- A notice names the attributes that were left out.

With `*`, `+` or no attributes the server still sends what this sign-in may read, and the package lets go of it as it arrives.
It has crossed the network by then.
**What protects these values is an account without the right to read them**, so give the connection one.
A password that somebody wrote into another attribute, such as a description, is shown like any other text.
So is one in an attribute your own schema made for it under a name the package does not know, also where the schema derives it from `userPassword`.

## What the values mean

- An attribute with one value is a text and one with several is a list, in the order of the server.
- `objectGUID` and attributes like it are written as GUIDs, `objectSid` and attributes like it as `S-1-5-...`, and other bytes that are no text as base64.
- A time has a second column beside it with the instant in UTC, such as `whenCreated (time)`.
  `never` is an account without an end.
- A cell holds 256 KiB of whole values, and a notice says where not all are shown.
- A server may give a long attribute in parts, as a domain controller does.
  A notice then says how to ask for the next part, such as `member;range=1500-*`.

## Short and empty answers

- A directory answers without an entry also where it does not let this sign-in read, so an empty answer says that.
  Where the schema can be read, it also says which attribute of the filter the schema does not have.
- Where some entries are hidden from this sign-in and others are not, the server tells nothing of it, so the count is the count of what this sign-in may read.
- A server may end an answer at a limit for this sign-in.
  The entries that came are shown, and a notice says which limit it was.
  An administrator sets it with `sizelimit`, `timelimit` and `limits` on OpenLDAP, with `nsslapd-sizelimit`, `nsslapd-pagedsizelimit`, `nsslapd-timelimit` and `nsslapd-lookthroughlimit` on 389 Directory Server, and with `MaxPageSize`, `MaxQueryDuration` and `MaxValRange` on a domain controller.
- An answer is asked for in pages, but for the server's own entries, such as those of `cn=config`, which are asked for at once.
  A server that answers this sign-in no pages gives no entry at all, and the notice repeats what it said.
- Parts of an answer that stand at other addresses are counted and named, and not followed.
  A domain controller names its configuration and the zones of its name service so; where the same server holds them, `-b` with the name behind the address reads them.

## Reading while others write

An answer is no snapshot: an entry that is added, renamed or removed while an answer is read may be in it or not.
"Load more" goes on where the page stopped, on the connection it came on.
The four newest results can be continued, for ten minutes and with at most 32 MiB held.
A page that is no longer held is refused, and the command has to be run again.
A level of the Keys panel is read at once when it is opened, and its later pages show it as it was then, for a minute.

## Limits

- One command may have 65,536 bytes.
- One message of the server, which holds one entry, may have 16 MiB, and one entry 200,000 values.
- One page may read 32 MiB, and an unlimited result ends at 100,000 entries.
- A result has at most 1,000 columns.
- A level of the Keys panel shows 10,000 entries.
  What is typed is asked for at the server, so it finds names behind these.
- A source shows 256 KiB of each value and 1,000,000 characters in all.
- A request may take 60 seconds or the statement timeout of the connection, whichever is shorter, and the sign-in 10.
- The schema is read once and kept for five minutes.

## Measured against live servers

`bun run live:ldap` starts each release the manifest names as tested, and checks the built bundle under Bun and under Node.js.
It signs in with each form, in the clear, with StartTLS and with TLS from the start, and reads entries, levels, sources and the schema.
It asks for the attributes with password data as the administrator of each server, and looks for their values in everything the package answers.
It compares every entry before and after all of it.
Not measured: Active Directory, Kerberos sign-in, replicas and a load balancer in front of several servers.

## Security notes

- The password is kept out of every message, in the form it was entered and in its encoded forms.
- An entry is a person's data, with names, addresses and memberships, and is shown to everyone who may use the connection.
- Without TLS everything can be read on the path, the password included.
- Test Connection says where the certificate is not checked, where the password goes in clear text and where the sign-in is anonymous.
