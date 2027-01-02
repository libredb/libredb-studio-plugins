# DICOMweb archive

`@libredb/provider-dicomweb` reads what an archive of medical images says about them, with the searches of DICOMweb™ in the editor.
DICOMweb™ is the name of the web services of the DICOM® standard.
DICOM® is the registered trademark of the National Electrical Manufacturers Association for its Standards publications relating to digital communications of medical information.
The package has been run against Orthanc 1.13.1 and dcm4chee-arc 5.36.0, the second one with its sign-in through Keycloak 26.8.4 as well.
It writes nothing: every request is a `GET`, and the one `POST` is the request for a token.
It reads no image: what it shows are studies, series, instances and the elements that describe them.
No study is asked for before a person asks for one: the tree sends nothing, and opening a connection, the health and Test Connection search for a study that does not exist.

Names and numbers of patients stand in the address of a search, since DICOMweb has no other place for them.
So they also stand in the access log of the archive and of every proxy on the way.
The UIDs of a study, a series and an instance stand there too.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The archive, or the gateway in front of it. |
| `port` | Default `8042`, as Orthanc has it; dcm4chee-arc has `8080`. |
| `apiPath` | The path in front of `/studies`: `/dicom-web` for Orthanc, `/dcm4chee-arc/aets/DCM4CHEE/rs` for the archive `DCM4CHEE` of dcm4chee-arc, `/` for none. |
| `authMethod` | How to sign in: `none`, `basic` for a user and a password, `bearer` for a token, or `oauth` for OAuth2 client credentials. |
| `user` | The user, or the client's id. |
| `password` | The password, the token or the client's secret. |
| `tokenUrl` | Only with `oauth`: the whole address tokens are asked at, such as `https://example.com/oauth2/token`. |
| `oauthScope` | Only with `oauth`: the scopes to ask for, with a blank between them. |
| `allowInsecureAuth` | Connects without TLS to a host that is not this machine. |

What an archive says of its studies is as much a secret as the password.
So a connection without TLS is refused, also one without a sign-in, unless it goes to this machine, through an SSH tunnel, or `allowInsecureAuth` is set.
An SSL mode that checks the certificate holds it against the host the connection is for, through an SSH tunnel too.
The requests name that host as well, so a gateway that serves several names finds the right one behind a tunnel.

With `oauth` a token is asked for when one is needed, and again a minute before it ends.
The client's id and secret go to the address in `tokenUrl` and nowhere else.
A token address on another host is reached directly, not through the SSH tunnel of the connection, and its certificate is always checked.

## The account

Make an account or a client for Studio that only reads, and only the studies it should see.
The package sends no write, and an account that cannot write does not have to trust it in that.

Studio asks after an open connection from time to time, and each such request signs in.
So close a connection whose password or secret was changed on the archive: with the old one each of them counts as a wrong try there.

Test Connection says so where an archive answers a study to the search for one that does not exist, since it passes over that filter then.

## The request

The standard's own form of an address, without the archive in front.
An archive is read in three steps, from a study to its series and from there to what is said of each instance:

```text
GET /studies?PatientName=Doe*&StudyDate=20260101-20260131
GET /studies/1.2.840.113619.2.55.3/series
GET /studies/1.2.840.113619.2.55.3/series/1.2.840.113619.2.55.3.1/metadata
```

Each line is a request of its own: the editor sends one at a time.
`GET` may be left out, and a whole address of the connection's own archive may be pasted.
A long search goes on in the next line where that one starts with `&`, or with the first `?` of the request, and a line that starts with `#` is a comment.

| Form | What it reads |
|---|---|
| `/studies?...`, `/series?...`, `/instances?...` | what fits every filter, in the whole archive |
| `/studies/<UID>/series?...`, `/studies/<UID>/instances?...` | the same in one study |
| `/studies/<UID>/series/<UID>/instances?...` | the same in one series |
| `/studies/<UID>/metadata` | every element of each instance of a study |
| `/studies/<UID>/series/<UID>/metadata` | the same for a series |
| `/studies/<UID>/series/<UID>/instances/<UID>/metadata` | the same for one instance |

A `+` is a plus sign here and `%20` is a blank.

Four parameters are no filters:

| Parameter | What it does |
|---|---|
| `limit` | The most rows of the whole result. Without one it goes on for as long as rows are asked for. |
| `offset` | How many rows are left out at the start. An archive has an order of its own, so this is of little use by itself. |
| `includefield` | More elements for each row: words such as `PatientAge`, numbers such as `00101010`, or `all`, with a comma between them. Write it last, since the editor offers filters behind each `&`. |
| `fuzzymatching` | `true` asks for names that sound alike. |

Not taken: every method but `GET`, the images and their frames, thumbnails and bytes, and parameters that only some archives know, such as `orderby`.

## Filters

An archive states nowhere which filters it takes, and one that does not know a filter may pass over it and answer everything.
So the list is closed, and a search with another filter is refused with nothing sent.
Each filter is written by its word or by its number, such as `PatientID` or `00100020`.

| Where | Filters |
|---|---|
| every search of the whole archive | `StudyDate`, `StudyTime`, `AccessionNumber`, `ReferringPhysicianName`, `StudyDescription`, `PatientName`, `PatientID`, `IssuerOfPatientID`, `PatientBirthDate`, `PatientSex`, `StudyInstanceUID`, `StudyID` |
| studies alone | `ModalitiesInStudy` |
| series and instances | `Modality`, `InstitutionName`, `StationName`, `SeriesDescription`, `InstitutionalDepartmentName`, `PerformingPhysicianName`, `BodyPartExamined`, `SeriesInstanceUID`, `SeriesNumber`, `PerformedProcedureStepStartDate`, `PerformedProcedureStepStartTime` |
| instances alone | `SOPClassUID`, `SOPInstanceUID`, `InstanceNumber` |

Below a study or a series the filters of what the path names are left out.

A value has to have the one form that archives read alike:

| Type | Form |
|---|---|
| a date | `20260131`, or a span as `20260101-20260131`, `20260101-` or `-20260131` |
| a time | a span as `090000-120000`, `090000-` or `-120000` |
| a text | any, with `*` for any signs and `?` for one, and no comma and no `&`: write `?` in its place |
| a name | the same: `Doe*`, `Doe^Jane`, `*Jane*` |
| a code | `F`, and for a modality several as `CT,MR` |
| a UID | one, or several with a comma between them |
| a number | a whole one |

A text or a name needs a letter or a digit beside `*` and `?`.
For some archives `?` stands for no letter beyond ASCII, where `*` does, and a name in another spelling than the first is found with a `*` in front, as `*山田*`.
A span of dates and a filter of the time beside it are refused, since an archive may read the two together as one span.

A name with a small letter may be another one for an archive: `testa*` finds `Testa^Anna` in Orthanc 1.13.1 and does not in dcm4chee-arc 5.36.0.

## What is checked

After each answer every row is held against the filters, and where one of them has another value the whole answer is refused, with the filter's name and how many rows it was.
Nothing of such an answer is shown, since the filters of a search stand for the rows a person wanted to see.

The check is lenient where archives read a value in their own way: upper and lower case, accents, the three spellings of a name, old dates as `1963.07.12`, and `?`, which may stand for any number of signs, since one letter may be several of them.
Of a name the parts that were typed have to stand in it in their order, each as a whole one where no `*`, `?` or blank stands beside it.
An archive may find a patient by another number than the one its rows show.
Where that seems so, `OtherPatientIDsSequence` is asked for too, and the rows are shown with it where it has the number that was asked for.

A row that leaves the element out, or has it empty, cannot be checked, and the result says how many there are.
Names are not checked with `fuzzymatching=true`, and a study whose `ModalitiesInStudy` lacks the modality that was asked for is told of and shown, since an archive may count it from series it does not show.
A search below a study or a series is refused where a row belongs to another one.

## Rows

A result has a column for each element by the standard's word for it, the UIDs first and the others in the order of the first rows that have them.
An element without a word, as a private one is, has its number as its column and is shown with its type.
An element a row does not have is left out of it; Studio's grid shows `NULL` there.

| In the archive | Shown as |
|---|---|
| one value | the value |
| several values | a list |
| a name | one text: `Yamada^Tarou=山田^太郎=やまだ^たろう` |
| a sequence | a list of objects under the same words |
| bytes | their size, or that they are in the archive |

Dates and times stay as they were sent, `19630712` and `101530.250000`.
A number keeps the digits the archive sent, and one that a JavaScript number would change is shown as its digits.

A search shows the few elements that an archive gives for each row, and those of `includefield`.
An archive may give an element without a value there although it has one; the result says so, and the metadata may have it.

## Pages

A request asks for at most 200 rows, and the next one goes on at the last row that was read.
A result ends with an answer that brings no new row, so a smaller cap of the archive's own cuts nothing off where it counts the rows that fit.
An archive that counts its cap and the offset before it looks at the filter may leave out rows that fit, and the result cannot tell how many: narrow the search there.
Once a search with a filter is answered with fewer rows than it asked for, the rest of it is asked for without a `limit`, since an archive may count the limit before it looks at the filter.
Where an archive refuses to go on behind the rows it gave, it is asked from the start again, and the result says that more may match.
Where it takes neither, as an archive may after many thousand rows, the next page is refused with a sentence that says how far it went.

An archive does not hold its list still while it is read.
A study that came or went between two requests may be missing, and where the package can tell it says that the list changed.

The button that loads more rows goes on where the page stopped; the last four results are held, and one that was let go has to be run again.
An answer may hold 32 MiB and 1,000,000 values, which is the metadata of a few thousand instances.
A search is asked for again with fewer rows where an answer is larger; metadata is one answer, so read a series or search the instances with `includefield` there.

## What a result says

- That nothing matches, or that the sign-in may not see what does: an archive does not tell the two apart.
- That `limit` was reached and more rows follow.
- That it was read in more than one answer.
- That the archive's list changed while it was read.
- How many rows do not state what was asked for.
- Which elements of `includefield` no row has a value for.
- What the archive warns of itself.

A sentence repeats no value of a search and no UID, and where the archive's own text does, `[value]` stands in its place, since Studio writes errors into its log.

## Masking

Studio masks a column by its name, and none of its built-in rules reaches an element of DICOM, neither `PatientName` nor `PatientID` nor `PatientBirthDate`.
An administrator who wants them masked adds a rule with these patterns:

```text
Patient.*
OtherPatient.*
.*PatientIDs?
.*Physicians?.*
.*Person.*
OperatorsName
AccessionNumber
StudyID
```

These reach a patient, the physicians, the operators and the numbers of an order.
A few more elements can hold a name, such as `ReviewerName` and `VerifyingObserverName` of a report.

No rule by name reaches a name inside a sequence, in a description or in a private element, and none reaches the request in the editor.

## The words of the elements

The words of the elements are those of pydicom 3.0.2, which takes them from edition 2024c of the standard.
A maintainer makes the table anew from that version's wheel with `bun run dicom-elements <path of the wheel>`.
