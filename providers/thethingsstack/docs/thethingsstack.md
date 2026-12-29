# The Things Stack

`@libredb/provider-thethingsstack` reads a LoRaWAN network server, The Things Stack 3.37.0, over its HTTP API: applications, end devices, gateways and their state.
It only reads: it holds ten GET routes and no other, whatever the API key allows.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The server's host, such as `eu1.cloud.thethings.network`; the dialog splits a pasted `https://` address into its parts. |
| `port` | Default `443`; a server without a proxy in front answers TLS on `8885` and plain HTTP on `1885`. |
| `password` | The API key, sent as a bearer header. |
| `identityServerHost` | Only for a deployment whose Identity Server answers on another host; it is dialled on the same port, and Test Connection then asks `host` a request too. |
| `apiPath` | The prefix a reverse proxy serves the API under, such as `/lora`; the package adds `/api/v3` itself. |
| `allowInsecureAuth` | Sends the key without TLS to a host that is not this machine. |

A user name, a database, namespaces and a TLS server name are refused, since the API has none of them or the package derives it.
A key is refused before it is sent only where it can be none: empty, with white space, with a leading `Bearer`, or with a character no header can carry; the server decides about any other.
The key is sent without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`; any other plaintext connection is refused before a socket is opened.
The certificate is checked against the host it is for, through an SSH tunnel too.
A tunnel carries one address, so it is refused together with `identityServerHost`.
Each device names the servers that hold its network state, so one registered on another cluster than `host` is listed here without that state.

## The API key

Create the key in the Console, on the application, gateway, organization or user it is to read.
These rights are enough:

| Key of | Rights |
|---|---|
| an application | `RIGHT_APPLICATION_INFO`, `RIGHT_APPLICATION_DEVICES_READ` |
| a gateway | `RIGHT_GATEWAY_INFO`, `RIGHT_GATEWAY_STATUS_READ` |
| an organization | those four, `RIGHT_ORGANIZATION_APPLICATIONS_LIST` and `RIGHT_ORGANIZATION_GATEWAYS_LIST` |
| a user | those four, `RIGHT_USER_APPLICATIONS_LIST` and `RIGHT_USER_GATEWAYS_LIST` |

Test Connection names the rights a key has beyond reading, the rights it lacks, and a key of an administrator.
Such a key is used all the same, since the package sends the same reads for every key.
A missing right hides the one count, part or read that needs it, and the refusal names the right.

## What it supports

- The tree: the key's applications with their end devices, and `Gateways` with its gateways; an application's or a gateway's key shows its own one.
  A device with neither `last_seen_at` nor `activated_at` says `never seen`; one that was created with either time, as an import can be, does not.
- A device's source: its registry entry, its network state and its uplink formatter; a gateway's: its registry entry and its connection, or its last one once that has ended.
  A click on a row opens this source.
  A JSON part is shown without indentation where indenting it would take more than 1,000,000 characters, and one longer than that is cut there.
  The JSON parts are what the server answered, less what is listed under Security notes, and the network state is without its uplinks.
- The menu of a device's row also offers "Read uplinks", which opens and runs the `uplinks` request below; a gateway's offers none, since its source shows all that its read does.
- The editor: one JSON read request, below.
- Health, and an overview that counts the devices of an application's key or the applications and gateways of an organization's or a user's, or says whether the one gateway is connected.
- Cancel stops a read and its open requests.

Agent mode and MCP are closed: the answers name devices, positions and network addresses, and no reduced form of them has been reviewed.

## The read request

```json
{ "read": "devices", "application": "app1", "order": "-last_seen_at" }
```

| `read` | Other members | A row is |
|---|---|---|
| `applications` | `order` | an application |
| `devices` | `application`, `order` | a device's registry entry |
| `device` | `application`, `device` | that entry with its network state and formatter type |
| `uplinks` | `application`, `device` | one of the last 20 uplinks the Network Server keeps, newest first |
| `gateways` | `order` | a gateway's registry entry |
| `gateway` | `gateway` | that entry with its connection |

`order` is the id, which is the default, `name` or `created_at`, and for devices also `last_seen_at`; a leading `-` reverses it.
The server takes more orders without following them, such as `dev_eui`, so the package refuses those.
The page is Studio's own; there is no member for a limit, a path or a field.
An id is 3 to 36 letters and digits with single hyphens between them, in either case, and is checked before anything is sent.

## What the values mean

- The server leaves out every zero, so a frame counter of 0 is shown as 0 where the session is there, and empty where it is not.
- `last_seen_at` is the Identity Server's, which learns of an uplink some seconds late.
- `battery_fraction` runs from 0 to 1; the server's own name for it is `battery_percentage`.
- `battery_fraction`, `power_state` and `downlink_margin` are empty until the device has answered a status request.
- A gateway is `not connected` when the server has no connection of it or says when it ended, which is `disconnected_at`.
- A gateway's counters are text, as the server sends them, and count from the start of the connection, or of the last one once that has ended.
  A server with a cache service keeps an ended connection for 48 hours by default and stores its figures every 30 seconds, so they can lag, and one it had not stored is empty.
- An uplink's payload is still encrypted in the Network Server, so its length is shown and its bytes are not.
- Data rates are the server's indexes; what each means depends on the region, and the package does not translate them.

## Limits

- The tree holds 5,000 objects of an application or of `Gateways`, and one read answers 10,000 rows at most, saying so when it stops there.
- A list answer may hold 8 MiB and any other 2 MiB; a request may take 10 seconds, and 4 are open at once to one host.
- A list is read in pages of the server, at most 1,000 entries each: the fewest that hold the rows asked for, and of those the smallest.
  A list that ends within those rows can take one request more than larger pages would.
  A page of Studio at its default of 500 rows asks the server for at most 751 entries at once, which fits 8 MiB up to about 11 KB an entry; larger entries take a smaller page in Studio.
  A read without a limit asks for 1,000 at once, so it is refused where they average more than about 8 KB; the tree asks for much less of each entry.
- An answer is put together from such pages, so an entry made or deleted during a long read can move a row across two pages.
  A read warns when the number of entries changed meanwhile; as many made as deleted go unseen, and the tree has no place for the warning.
- A server that limits requests answers 429; the package does not repeat the request, and passes on the wait the server names.
  That answer was not measured: the tests hold it as the server's source writes it.
- Live uplinks are not here: The Things Stack publishes them on its own MQTT server, which speaks MQTT 3.1.1 alone (measured on 3.36.2).
  Studio's MQTT provider speaks MQTT 5.0, so reading them there takes a bridge of your own between the two.

## Measured against a live server

`bun run live:thethingsstack` starts the image the manifest names as tested, fills it, sends it a join and uplinks through a simulated gateway, and checks the built bundle under Bun and under Node.js.
It also compares the server before and after: no device of the application with the traffic, no application and no gateway has a new time of change, and no downlink counter of those devices moved.
Its `--capture` option writes the answers the tests replay (`tests/fixtures/thethingsstack-3.37.0/README.md`).
Not measured: The Things Stack Cloud, The Things Network, and an Identity Server on a host of its own with another certificate.

## Security notes

- Root keys, session keys, a gateway's LNS secret and CUPS key, and claim codes are never asked for, and a member named like one is dropped from every answer at any depth.
  For the same reason an entry a user or a gateway named `key`, `token`, `secret` or `password` is not shown, in attributes, locations and the versions, metrics and advanced values of a gateway's status.
  A read then warns with the names, at most 20 of them and 40 characters of each, and a source has a part `Left out` with the same sentence; the tree says nothing.
- An uplink formatter is shown as its author stored it, so a secret written into the script is shown too.
- Positions of devices and gateways and the gateways' IP addresses are shown to everyone who may use the connection: treat them as sensitive.
- The API key is kept out of every message, in the form it was entered and in its encoded forms, also where the server repeats it.
- A redirect is refused, so the key goes to the configured hosts alone.
