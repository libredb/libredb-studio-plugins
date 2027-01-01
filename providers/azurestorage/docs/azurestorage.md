# Azure Storage

`@libredb/provider-azurestorage` reads the blobs, tables and queues of one Azure storage account over the REST APIs of its services.
Everything this document calls measured was measured on Azurite 3.38.0, Microsoft's emulator; an account in Azure has not been measured, and what differs there is taken from Microsoft's documentation.
The package writes nothing, and it takes no message from a queue.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The account's address for blobs, such as `myaccount.blob.core.windows.net`; the dialog splits a pasted `https://` address into its parts. For Azurite, its own address. |
| `port` | Default `443`, and `10000` where a connection to Azurite states none. |
| `authMethod` | The sign-in: `key`, `sas`, `application` or `token`; empty is `key`. |
| `password` | The account key, the SAS, the application's client secret or the access token. |
| `user` | The application (client) ID, for `application` alone. |
| `tenantId` | The directory (tenant) ID, for `application` alone. |
| `account` | The account of Azurite, `devstoreaccount1` where it is empty. An address in Azure names its account. |
| `database` | Only this resource: `containers/name`, `tables/name` or `queues/name`. |
| `allowInsecureAuth` | Reads an emulator without TLS on a host that is not this machine. |

The addresses for tables and queues are found from the one for blobs: in Azure beside it, and at Azurite on the two ports after it, queues first.
An address with a DNS zone, the `-secondary` address of an account, and the clouds of `core.windows.net`, `core.usgovcloudapi.net`, `core.chinacloudapi.cn`, `core.sovcloud-api.fr` and `core.sovcloud-api.de` are known.
An address in Azure is reached over TLS with its certificate checked, so SSL mode `verify-system` is the one for it.
A custom domain is not read: enter the account's own address.
There is no SSH tunnel, since an account answers under three addresses and a tunnel forwards one.

The dialog also takes a connection string, as the portal shows it under Access keys or for a SAS, and `UseDevelopmentStorage=true`, and fills the fields and the SSL mode from it.

## Sign-in

| Sign-in | What to enter | The least that is enough |
|---|---|---|
| Account key | The base64 text under Access keys in the portal | A key has no smaller form: it reads and changes everything in the account, whatever Studio does. |
| SAS token | The text that begins with `sv=`, with or without a question mark | Services blob, table and queue, resource types service, container and object, permissions read and list (`ss=bqt&srt=sco&sp=rl`) |
| Entra application | Tenant ID, Client ID and the value of a client secret | The roles Storage Blob Data Reader, Storage Table Data Reader and Storage Queue Data Reader on the account |
| Access token | The text `az account get-access-token --resource https://storage.azure.com/ --query accessToken -o tsv` prints | The same roles for the person |

- One of the three services is enough to connect.
  The other two are marked as unavailable in the tree, each with its reason, and Test Connection says so.
- A SAS for one container, table or queue, and a role on one of them, cannot list the account.
  Name the resource under Only this resource: the connection then reads that one and nothing else.
- A SAS for one blob or one directory is refused, as it cannot list.
- A SAS of a table can be limited to a range of keys (`spk`, `srk`, `epk`, `erk`).
  Each result under it says that entities outside the range are not shown, and no number of entities is stated.
- An application's token is asked for at `login.microsoftonline.com`, or at the sign-in host of its cloud, so Studio's server has to reach it.
  It is held in memory and asked for again five minutes before it ends.
- An access token works for about an hour.
  It is sent over TLS alone.

Azurite does not check the clock or the address (`sip`) of a SAS as Azure does, and it knows no roles, so the sentences for those refusals are written from Microsoft's documentation.

## The three reads

The editor takes one JSON object with one of three reads.
A member the read does not have, a member written twice and any other text are refused before anything is sent.
The text may hold 64 KiB.

### Entities

```json
{"entities": {"table": "orders", "filter": "PartitionKey eq 'eu' and amount gt 100", "select": ["RowKey", "amount"], "limit": 1000}}
```

- `filter` is a filter in the service's own language and is sent as it is written.
  `7L` is a whole number of 64 bits, `7` one of 32, `'7'` a text, and `datetime'2027-01-01T00:00:00Z'` a time.
  A value of another type than the property has matches nothing, and an empty result says so.
- A filter that does not compare `PartitionKey` makes the service read the whole table, and the service bills each request.
- `select` names the properties to read.
- `limit` is a whole number from 1.

`PartitionKey`, `RowKey` and `Timestamp` are the first columns, and each other property is a column from the page on it first appears in.
The type of a column is that of the entities which brought it, and where they have two, both are named, such as `number | string`.
A property an entity does not have has no cell; Studio's grid shows `NULL` there.

| Type in the service | As it is shown |
|---|---|
| `Edm.Int64` | a number, or the text of its digits where a number would round it |
| `Edm.Int32`, `Edm.Double` | a number; `NaN` and the infinities are texts |
| `Edm.DateTime` | the text as it was sent, with up to seven digits after the second |
| `Edm.Binary` | base64 |
| `Edm.Guid`, `Edm.String`, `Edm.Boolean` | as they are |

### Blobs

```json
{"blobs": {"container": "reports", "prefix": "2026/", "delimiter": "/", "include": ["versions"], "limit": 1000}}
```

- Without `delimiter` the blobs of every level are listed; with `/` the next level, where a folder is a row of the kind `folder`.
- `include` takes `snapshots`, `versions`, `deleted`, `metadata` and `uncommittedblobs`, and each brings its columns.
- The columns are `name`, `kind`, `size`, `modified`, `content_type`, `tier` and `blob_type`.

### Messages

```json
{"messages": {"queue": "jobs", "limit": 32}}
```

- This is a peek: it shows the next messages and leaves them where they are, and the count of times taken does not change.
- A queue shows at most 32 messages at once and has no second page.
- A message that was taken and not deleted is hidden for a time, and a peek does not show it.
- The columns are `text`, `decoded`, `inserted`, `expires`, `times_taken` and `id`.
  `decoded` is filled where the text is base64 of readable text, which many programs write; a short word that is base64 by chance is decoded too, so `text` stays beside it.

The same address without the word for a peek takes messages from their reader.
So the package holds this request as one literal text, and a test reads every request it can write for it.

## Pages

Entities and blobs are read page by page, and "Load more" goes on where the page stopped.
An answer of the service can be short, or empty, and still go on, as Microsoft documents for Azure; the package follows it until the service says it is the end.

A run stops after 100 requests or 50 seconds.
The result then says so, and what makes the read shorter: a comparison of `PartitionKey` for entities, a longer prefix for blobs.
Cancel ends the request.

A connection holds the place of a result by its text.
A page whose place is no longer held is not offered; run the read again.

## The tree and the Keys panel

- Containers, tables and queues stand in the tree, up to 10,000 of each.
- A table has `PartitionKey`, `RowKey` and `Timestamp`, and the properties of a sample of up to 100 entities.
- A container and a queue open with their properties and metadata.
  The number of messages of a queue is approximate, and it counts the hidden ones.
- The Keys panel walks a container level by level, and takes the beginning of a name as its filter.
- A blob opens with its properties, its metadata and a preview of its first 64 KiB: as text, or as 256 bytes in hexadecimal where they are no text.
- A blob is saved as a file, with the bytes as they are stored: one with `Content-Encoding: gzip` is saved as gzip.
  A blob that changes while it is saved ends the saving.
- A blob in the archive tier cannot be read; its properties can.
- Versions and Snapshots writes the read that lists those of a blob.

Health is the time of one request.
The overview shows the number of containers, tables and queues, and the kind of the account with its replication where the sign-in may read it.

## What is sent

| Request | For |
|---|---|
| `GET /?comp=list` at blobs and queues, `GET /Tables` | the lists of containers, queues and tables |
| `HEAD /container?restype=container`, `HEAD /queue?comp=metadata`, `HEAD /container/blob` | properties and metadata |
| `GET /container?restype=container&comp=list` | blobs |
| `GET /container/blob` with a range and the blob's ETag | the preview, and saving a blob |
| `GET /?restype=account&comp=properties` | the kind of the account |
| `GET /table()` | entities |
| `GET /queue/messages?peekonly=true&numofmessages=n` | the next messages |

Every request names the version `2021-12-02` of the API.
Blobs and queues are read over a transport that can send `GET` and `HEAD` alone.
No redirect is followed, and no request is sent a second time, but for one: where the service no longer takes an application's token, a new one is asked for, once.

Agent mode and MCP are closed.

## Limits

- An answer may hold 32 MiB for entities, 16 MiB for a list and 4 MiB for messages, and the answers to one call of the tree or the overview 64 MiB together.
- An answer may hold 1,000,000 values for entities and 250,000 parts for a list.
- A result of entities holds at most 1,000 columns; `select` names the ones to read.
- The address of a request holds at most 16,384 bytes, so a filter has to be shorter than that with its escapes.
- A blob whose name has a `.` or `..` between slashes cannot be opened, because that part is taken out of an address on its way.
- A list that holds a sign XML does not allow cannot be read past it.
- Files and Data Lake directories are not read as such: an account with directories shows them as the blobs they are.
