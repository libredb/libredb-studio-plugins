# Apache ZooKeeper

`@libredb/provider-zookeeper` shows the nodes of a ZooKeeper server level by level, and reads and writes them with ten commands of `zkCli.sh`.
It speaks the client protocol itself and needs nothing installed beside it.
It has been run against ZooKeeper 3.8.8, 3.9.7 and 3.10.0.

## Connection fields

| Key | What it does |
|---|---|
| `host` | One server, without a list and without a path. The package stays with it and does not follow the other members of an ensemble. |
| `port` | Default `2181`, or the server's `secureClientPort` with an SSL mode. |
| `user`, `password` | Optional. A password needs a user. |
| `signIn` | `digest`, the default, or `sasl` for SASL DIGEST-MD5. |
| `allowInsecureAuth` | Sends the sign-in without TLS to a host that is not this machine. |

A database, namespaces and a TLS server name are refused, since ZooKeeper has none of them or the package derives it.

- **Digest** is what `addauth digest` does.
  The server does not check the password: a wrong one shows only as missing rights, and Test Connection says so.
  The user `super` works with it.
- **SASL** needs a JAAS configuration on the server, and from ZooKeeper 3.9 also `zookeeper.fips-mode=false` there.
  A wrong password is refused, and the server has to prove that it knows the right one before anything is asked of it.
- **A client certificate** of the SSL settings is a sign-in by itself, and can stand beside the other two.

A sign-in goes without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
Every connection, the one that asks for the server's state among them, goes to the address that was given.

## What it supports

- The Keys panel: one level at a time, in the order of the names, from the folder `/` on.
  What is typed behind the last `/` filters the level by the beginning of the name.
- The source of a node: its data as it is stored, its figures and its access list.
- The editor: one command, below.
- Health, and an overview of what the server says of itself.
- Cancel, for reads and writes.

The panel has no row for the root itself: `get /` and `getAcl /` read it in the editor.
The name of a node opens its source, and the arrow before it opens the nodes below.
There is no tree of objects, and agent mode and MCP are closed: a node often holds the configuration of another system, secrets included, and no reduced form of it has been reviewed.

## The commands

Flags stand before the path.
Behind the path a word that is written like a flag, a hyphen with a letter or a second hyphen, is refused, and data that looks like one stands between single quotes, as in `set /a '-s'`.

| Command | A row is | Right it needs |
|---|---|---|
| `ls [-s] [--data] <path>` | a child with its figures, with `--data` also its value | READ on the node, and on each child for its figures |
| `get [-s] <path>` | the node with its value | READ |
| `stat <path>` | every figure of the node | READ |
| `getAcl [-s] <path>` | an entry of the access list | READ or ADMIN |
| `getAllChildrenNumber <path>` | the number of nodes below | READ |
| `whoami` | an identity of the connection | none |
| `create [-s] [-c] [-t <ms>] [-b] <path> [<data>] [<acl>]` | the new node | CREATE on the parent |
| `set [-s] [-v <version>] [-b] <path> <data>` | the node's new version | WRITE |
| `delete [-v <version>] <path>` | the deleted path | DELETE on the parent |
| `setAcl [-s] [-v <version>] <path> <acl>` | the new version of the list | ADMIN |

- A command is one line of words.
  Data with spaces, quotes or line breaks stands between single quotes, as in `set /a '{"a":1}'`, and `#` begins a comment.
  Outside of single quotes, quotes and backslashes are read as a shell reads them.
  A word in which a quote opens behind its first character, such as `{"a":1}`, is refused, since a shell takes that quote away and `zkCli.sh` keeps it.
  So is one in which a second quote opens behind the first, such as `'it's','that's'`.
  A single quote within single quotes is written `'\''`, as a shell takes it; `zkCli.sh` 3.10.0 ends the word there and stores `it` for `'it'\''s'`.
  `"it's"` is the same for both.
  A line break of typed data is stored as LF, also where the text had CR LF or CR; `-b` keeps the bytes.
- `-s` of `create` lets the server add a number to the name, `-c` makes a container and `-t` a node with a time to live, for which the server needs `extendedTypesEnabled`.
  Of the other commands `-s` is taken and changes nothing: `ls`, `get` and `set` show figures of the node without it, and those of a node whose access list is read or set are in `stat`.
- `-b` takes the data as base64, for bytes that are no text.
- `-v` writes only where the node still has that version, so a change that came in between is not overwritten.
  Without it any version is meant.
  `setAcl` compares the version of the list, `aversion`.
- **A node created without an access list is open to everybody**: everyone who reaches the server can read, change and delete it.
  A notice says so behind the command.
  `auth::cdrwa` as the list gives it to the own sign-in alone.
- `create` without data makes a node without a value, which is not the same as one with an empty value, `''`.

An access list is `scheme:id:permissions`, joined by commas, with the letters `c`, `d`, `r`, `w` and `a`.
The package takes the schemes `world`, `auth`, `digest`, `ip`, `sasl` and `x509`, and a digest entry only with its whole hash.

`set`, `delete` and `setAcl` ask before they run.
A read-only connection refuses the four commands that write before anything is sent, and the part of the package that sends requests refuses them a second time.

Ephemeral nodes, watches, `ls -R` and `deleteall` are not offered, and each is refused with its reason.

## What the values mean

- `encoding` is `utf8` where the bytes are text, `base64` where they are not, `empty` for a value of no bytes, and nothing where the node has no value.
- A value is cut at 256 KiB and a notice says so; `dataLength` is the whole.
- The numbers of the server's log, such as `czxid`, and `ephemeralOwner` are hexadecimal, as `zkCli.sh` writes them.
  Times are UTC.
- `access` of `ls` is `no READ` for a child this sign-in may not read.
  ZooKeeper 3.10 tells nothing of it, and earlier releases tell its figures.
- The hash of a digest entry is never shown: the user stands alone, and a notice says so.

## Stopping, and a connection that ends

A read that is stopped ends at once.
A write is sent once and never again.
Stopped after it left, its end is waited for, for up to 2 seconds, and told: it was carried out, or the server refused it.
Where the end does not come, or the connection ended while the write was out, the message says that the write may have been carried out and that the node should be read first.
Where nothing was sent, the message says that.

A value above the server's `jute.maxbuffer`, 1 MiB by default, makes the server close the connection; the message names that setting.
The next command opens a new one, to the same address and through the same steps.

## Reading while others write

The server has no pages, so each part of a level lists the names again and goes on behind the last one.
A child that stays is neither missed nor told twice, whatever others create or delete between two pages.
"Load more" goes on from what the session holds: the last part of the four newest results, at most 32 MiB of them.
A page that is no longer held is refused, and the command has to be run again.

In an ensemble a read is answered by the server of the connection.
It can be behind a write that was made through another server, and never behind one of the same connection.
A server without a majority of its ensemble serves no command; the message says so, and the same connection works again once the majority is back.

## What a connection leaves on the server

Reads change no node.
Opening and closing a connection is one transaction of the ensemble each, as with every client, on a read-only connection too, so the server's last zxid grows with both.
An open connection keeps its session with a ping every few seconds.
A connection that is cut, or closed while 1,000 requests are out, leaves its session to the server, which ends it once its timeout is over.

## Limits

- One command may have 1 MiB, and 10,000 words or shell characters outside of single quotes.
- One answer may take 32 MiB and 1,000,000 names.
  All answers to one command may take 256 MiB, and those to another call 64 MiB.
  A result that reaches this ends there with a notice.
- An unlimited `ls` lists the names again for every 5,000 rows, so for a very large level this bound counts the names many times.
- A source shows the first 1,000,000 characters of the data.
- A request may take 30 seconds or the statement timeout of the connection, whichever is shorter, and health and Test Connection 5.

## Measured against a live server

`bun run live:zookeeper` starts each release the manifest names as tested, in four configurations, and checks the built bundle under Bun and under Node.js.
It signs in with each form, stops reads and writes in each order over a connection with 20 ms each way, 20 times each, cuts the connection of a write, and looks on the server for what each message says.
It compares every node before and after all reads, and reads a level while another client creates and deletes.
With `--large` it reads a level of 400,000 nodes, and with `--ensemble` it stops two of three servers and starts them again.
Its `--capture` option writes the answers the tests replay.
Not measured: Kerberos, enforced quotas, a load balancer in front of an ensemble, and other servers that speak the protocol.

## Security notes

- The password is kept out of every message, in the form it was entered and in its encoded forms.
- A row is what a client stored, so a secret in a node is shown to everyone who may use the connection.
- Without TLS everything but a SASL password can be read on the path, the values of the nodes included.
- Test Connection says where no sign-in was given, where the sign-in is the super user, and where it may not read `/`.
