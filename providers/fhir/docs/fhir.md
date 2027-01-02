# FHIR server

`@libredb/provider-fhir` reads the records of a server that speaks HL7 FHIR, with the standard's own search in the editor.
HL7® and FHIR® are registered trademarks of Health Level Seven International, and their use does not constitute endorsement by HL7.
The package has been run against HAPI FHIR 9.0.0 as a server of FHIR 4.0.1, 4.3.0 and 5.0.0, Blaze 1.14.1 and Medplum 5.3.1, and what this document says of a server was measured there.
It writes nothing: every request reads, and the only POST among them are a search and the request for a token.
No record is asked for before a person asks for one: opening a connection, the tree, the health and Test Connection ask for the server's description and for numbers alone.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The server, or the gateway in front of it. |
| `port` | Default `8080`, as HAPI FHIR and Blaze have it; Medplum has `8103`. |
| `apiPath` | The path in front of the kinds of record: `/fhir` for HAPI FHIR and Blaze, `/fhir/R4` for Medplum, `/` for none. |
| `authMethod` | How to sign in: `none`, `basic` for a user and a password, `bearer` for a token, or `oauth` for OAuth2 client credentials. |
| `user` | The user, or the client's id. |
| `password` | The password, the token or the client's secret. |
| `tokenUrl` | Only with `oauth`: the whole address tokens are asked at, such as `https://example.com/oauth2/token`. |
| `oauthScope` | Only with `oauth`: the scopes to ask for, with a blank between them. |
| `allowInsecureAuth` | Connects without TLS to a host that is not this machine. |

The records are as much a secret as the password.
So a connection without TLS is refused, also one without a sign-in, unless it goes to this machine, through an SSH tunnel, or `allowInsecureAuth` is set.
The certificate is checked against the host it is for, through an SSH tunnel too.
The requests name that host as well, so a gateway that serves several names finds the right one behind a tunnel.

With `oauth` a token is asked for when one is needed, and again a minute before it ends.
The client's id and secret go to the address in `tokenUrl` and nowhere else: what a server states of where tokens are given is not read.
A token address on another host is reached directly, not through the SSH tunnel of the connection, and its certificate is always checked.

## The account

Make an account or a client for Studio that only reads, and only the kinds of record it should see.
The package sends no write, and an account that cannot write does not have to trust it in that.

With OAuth2 the scope is `system/*.rs`, or `system/*.read` on a server of the first version of SMART; for one kind it is `system/Observation.rs`.
Some servers take the scopes from the client's own settings and not from the request, so look at both.

Studio asks after an open connection from time to time, and each such request signs in.
So close a connection whose password or secret was changed on the server: with the old one each of them counts as a wrong try there.

An open asks for the number of records of a kind that is not of patients, `Organization` where the server has it.
A server that answers this with a number, that it may not be seen, or that it refuses such a count took the sign-in.
Test Connection tells of a sign-in that may not see that kind, of a server that refuses the count, and of one that passes over a filter it does not know.

## The request

One line, in the form the standard writes an address, without the server in front:

```text
GET Patient?family=Smith&birthdate=ge1960-01-01
GET Observation?patient=Patient/123&code=http://loinc.org|8867-4&_sort=-date&_count=100
GET Patient/123
GET Patient/123/_history
GET Patient/123/_history/2
```

Each line is a request of its own: the editor sends one at a time.
`GET` may be left out, and a whole address of the connection's own server may be pasted.
A long search goes on in the next line where that one starts with `&`, or with the first `?` of the request, and a line that starts with `#` is a comment.

| Form | What it reads |
|---|---|
| `Patient?...` | the records of one kind that fit every filter |
| `Patient/123` | one record |
| `Patient/123/_history` | its versions, the newest first |
| `Patient/123/_history/2` | one version |

A `+` is a plus sign here, as in a time zone, and `%20` is a blank.
`%26` is an `&` inside a value.

`_count` is the most records of the whole result; without one it goes on for as long as rows are asked for.
`_summary=count` answers the number of records alone.
`_include` and `_revinclude` bring records that belong to the matches, and `_elements` names the elements to read.

Not taken: every method but `GET`, operations such as `$everything`, a search over all kinds, and a search inside one record, which is written as a filter: `Observation?patient=Patient/123`.

A search is sent as a form in the body of a request, so that no value of it stands in an address, where the server and every proxy on the way would write it into their logs.
The id of a record that is read by itself, with its history and its versions, does stand in the address, and so in those logs.

## What is checked

The standard lets a server pass over a filter it does not support, and the answer then holds more records than were asked for.
So a search is checked by the server's own description before it is sent, and refused with nothing sent where

- the server states no such kind, or no such filter for it; `brithdate` is asked back as `birthdate`,
- the filter's type takes no such modifier,
- a value is empty, or one between commas is,
- a value of a text filter holds neither a letter nor a digit, such as `name=*`,
- a filter behind `_has` has a modifier,
- a date is no year, month, day or time in the form `2026-12-10T08:00:00Z`, with a comparison such as `ge` in front or none,
- `ge` or `le` stands before a year or a month: write the whole day, such as `ge2026-01-01`, and `lt2027-01-01` for the end of a year,
- a kind stands as a modifier of a reference: write `subject=Patient/123` and not `subject:Patient=123`,
- a name is one that servers pass over, such as `_text`, `_content` or `_filter`.

A day alone, as in `date=2026-12-10`, is a whole day for one server and its first moment for another, so the result says to write `date=ge2026-12-10&date=lt2026-12-11`, which every server reads alike.

The filters the standard gives every kind, `_id`, `_lastUpdated`, `_tag`, `_security`, `_profile`, `_source` and `_list`, are sent though a server does not state them, since one may take them and not say so.

A filter may lead over another record, as in `subject:Patient.family` or `_has:Observation:patient:code`, and each part of it is checked.
Write the kind of that record, as in `subject:Patient`: without it every filter that any kind has is sent, except behind `patient`, which is read as a patient.
Where `patient` leads to a group, as it may on `DeviceUseStatement` in version 4.0.1, write `patient:Group`.
Each search also asks the server to refuse what it does not know.

After the answer, the filters that the server says it used are compared with those of the text, and an answer that left one out is not shown.
An answer is shown only where it is what was asked for: a search of one kind with no other kind in it but what was included, the one record, the one version.

What cannot be checked: a server that states a filter, does not use it and does not say so, and the meaning of a value, such as a code of another system.
Where the server states no filter of a kind, the names are not checked and the result says so.

## Rows

A result has a column for each element, by its own name, `resourceType` and `id` first and the others in the order of the first records that have them.
An element a record does not have is left out of its row; Studio's grid shows `NULL` there.

A search shows these types as one line of text, and a list of them with `;` between its members:

| Type | Shown as |
|---|---|
| a code | `http://loinc.org\|8867-4 Heart rate` |
| a reference | `Patient/123 (Anna Smith)` |
| a measured value | `< 6.30 mmol/L (http://unitsofmeasure.org\|mmol/L)` |
| a period | `2026-12-01 to 2026-12-02` |
| an identifier, a telephone number | `http://example.com/mrn\|0001 (official)` |
| a name | `Dr. Anna Maria Smith (official)` |

An element with anything beside what its form shows is shown as its JSON, so nothing is left out of it without a word.
A record read by itself, and each version, takes none of these forms: every element stands there as the server sent it.
A search shows the text of a record for a browser (`text`) as its length.
Base64 of more than 1,024 characters is shown as its size, also in a record read by itself.
A number keeps the digits the server sent: `6.30` stays `6.30`, and one that a JavaScript number would change is shown as its digits.

| Column | What it is |
|---|---|
| `_searchMode` | `include` for a record that was asked for beside the matches |
| `versionId`, `lastUpdated` | in a history, the version and its time |
| `change` | in a history, `created`, `changed` or `deleted`, where the server says so |

## Pages

The server says with each answer where the next one begins, and the package goes on there, at the address of the connection and never at another one.
Where that place repeats the search it is sent as a form as well, and one that would put a filter into an address is not followed.
The button that loads more rows goes on where the page stopped; the last four results are held, and one that was let go has to be run again.

| | HAPI FHIR 9.0.0 | Blaze 1.14.1 | Medplum 5.3.1 |
|---|---|---|---|
| A record added between two pages | is shown | is not shown | is shown |
| Records deleted between two pages | the others are all shown | the others are all shown | as many others may be missing |
| A place the server no longer holds | the read ends with an error | the read ends with an error | there is none: a place is a number of records |

Medplum answers no place behind the 10,000th record, so narrow a search that is longer.

A record that was included is shown once, though the server sends it again with each page that leads to it.
A first answer over 32 MiB or 1,000,000 values is asked for again with fewer records; where a later one is too large, name the elements to read in `_elements` or write a smaller `_count`.

## What a result says

- That a day alone may be read as its first moment.
- That no record matches, or that the sign-in may not see those that do: a server does not tell the two apart.
- That `_count` was reached and more records follow.
- That it was read in more than one answer, so a record that changed meanwhile may be missing or come twice.
- That the server states more matches than it gave.
- That the server left elements out of some records, where the text asked for no part of them.
- What the server says of its answer itself.

A sentence repeats no value of a search, and where the server's own text does, `[value]` stands in its place, since Studio writes errors into its log.

## Masking

Studio masks a column by its name, and each element has a column of its own name here.
Of Studio's built-in rules, the one for addresses hides `address`, and the one for dates of birth hides the year and the month of `birthDate` and leaves the day.
None reaches `name`, `identifier`, `telecom`, `contact` or `photo`: an administrator who wants them masked adds a rule for each by that name.
A name can also stand in other places, such as the `text` of a record, the `contained` records, or the words beside a reference to a patient (`subject`).
