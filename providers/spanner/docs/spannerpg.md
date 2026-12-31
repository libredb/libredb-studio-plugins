# Google Cloud Spanner (PostgreSQL)

This package has not been run against Google Cloud Spanner yet.
What this document says of the service was read in Google's documentation; what it says was measured was measured on Google's emulator 1.5.63.
This connection type is for the databases of Spanner that have the PostgreSQL dialect.
It speaks Spanner's own API, not the protocol of PostgreSQL, and a PostgreSQL server cannot be reached with it.

[spanner.md](spanner.md) holds for this type too: how to tell the two types apart, rights, how a statement runs, what a stop leaves, long silent statements, sessions, panels, limits and the emulator.
This page says what is different.

## Connection fields

| Key | What it does |
|---|---|
| `authMethod` | Connect to: Google Cloud, or an emulator without a sign-in. |
| `project` | The project ID. |
| `instance` | The instance ID. |
| `database` | The database ID, 2 to 30 characters. |
| `password` | A service account key or an authorized user's file, as its JSON text, or an access token. Google Cloud only. |
| `role` | Optional: the database role the sessions are made with, for fine-grained access control. |
| `host` | The host of the emulator. Emulator only. |
| `port` | The gRPC port of the emulator, `9010` where it is empty. Emulator only. |

## Tree

The schemas come first, `public` among them, and in each its tables, views, change streams, sequences and functions.
This dialect has no property graphs and no models.
Names are quoted in every statement Studio writes, so a name in capitals is found.

## The editor

- A write shows rows with `RETURNING`.
- Spanner names no place for an error in this dialect, so the editor marks none.
- A hint is written `/*@ ... */`.

## Read-only connections

A statement passes that begins with `SELECT`, `WITH` or `TABLE`, under the same rules as in [spanner.md](spanner.md).
Refused besides are a backtick, a name written `U&"..."`, a text continued behind an `E'...'` and a call of a function whose quoted name holds a dot.

## What the values mean

Measured on the emulator.

| Type | Cell |
|---|---|
| `bigint` | a number, with every digit also beyond 2^53 |
| `double precision`, `real` | a number; `NaN`, `Infinity` and `-Infinity` as text |
| `boolean` | true or false |
| `bytea` | bytes |
| `numeric` | text, with every digit |
| `character varying`, `text` | text; both are named `character varying` |
| `date`, `interval`, `uuid` | the text Spanner sent |
| `timestamp with time zone` | text, in microseconds, as this dialect keeps it |
| `jsonb` | text |
| a list, `bigint[]` | a list, a null inside it kept |

In rows exported as `INSERT` statements an empty list is written `ARRAY[]`, which needs a cast, such as `ARRAY[]::bigint[]`, before it runs.
