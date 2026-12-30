# Google Sheets

This package has not been run against Google Sheets yet.
What this document says about Google Sheets was read in its documentation on 2026-12-30, whose pages are named beside it; what the package does was tried on a server scripted from that documentation, which says nothing about Google itself.
`@libredb/provider-googlesheets` reads one spreadsheet as tables over the [Google Sheets API v4](https://developers.google.com/workspace/sheets/api/reference/rest).
It writes nothing.
MCP is closed, and agent mode reads only the connection's health.

## Connection fields

| Key | What it does |
|---|---|
| `database` | The address of the spreadsheet from the browser, or the id between `/d/` and `/edit`. |
| `password` | The whole content of the JSON key file of a service account. |

A connection is one spreadsheet, and Google Drive is never asked for a list of others.
The sheet an address points at (`gid`) is not read, since the tree shows every sheet.
The address of a published page, with `/d/e/` in it, cannot be read.

## Setting it up

1. In the [Google Cloud console](https://developers.google.com/workspace/guides/create-credentials), choose or make a project and enable the Google Sheets API in it.
2. Under IAM and Admin, Service Accounts, create a service account.
   It needs no role: a role of the project gives no access to a spreadsheet.
3. On the account's Keys tab choose Add key, Create new key, JSON.
   The file is downloaded once.
   An organisation may forbid such keys.
4. Open the spreadsheet in Google Sheets, choose Share, enter the account's address, which is `client_email` in the key file, choose Viewer, take the tick from Notify people, and share.
5. In Studio, enter the address of the spreadsheet and the content of the key file.

**Everybody who may use the connection in Studio sees everything in the spreadsheet**, its hidden sheets, rows and columns included.
Access is taken back in the same Share window.
A key has no end date of its own: delete one that is no longer used on the Keys tab.

### Where the key goes

| Host | What it is sent |
|---|---|
| `oauth2.googleapis.com` | A text signed with the key, never the key itself. |
| `sheets.googleapis.com` | The token Google gave for it, in a header. |

Both are fixed, reached over HTTPS with the certificate checked, and a redirect is not followed.
The token has the scope `https://www.googleapis.com/auth/spreadsheets.readonly` and no other, [with which Google refuses a write](https://developers.google.com/workspace/sheets/api/scopes).
It lives in memory and is renewed a minute before its end.
No environment variable, file or metadata server of Studio's host is read for a credential.
No link, picture or address that stands in a cell is called.

## The editor

A request is one JSON object.

```json
{ "sheet": "Orders", "columns": ["Date", "Customer", "Total"] }
```

```json
{ "sheet": "Orders", "headerRow": 3, "cells": "B4:H200" }
```

```json
{ "table": "Invoices" }
```

```json
{ "range": "Rates", "headerRow": 1, "show": "text" }
```

| Member | What it says |
|---|---|
| `sheet`, `table`, `range` | Exactly one: the name of a sheet, a table or a named range, as the tree shows it. |
| `columns` | 1 to 500 names, as the result shows them, in the order wanted. |
| `headerRow` | The row of the sheet that holds the names, 0 for none. A sheet has 1 and a named range 0 where it is left out; a table has its own. |
| `cells` | Only with `sheet`: a rectangle such as `B5:H200`, `B:H` or `B5:H`. |
| `show` | `values`, `formulas` or `text`; `values` where it is left out. |

There is no filter, no order and no sum: the API has none for a reader.
Make them in the spreadsheet and read the result, for example with `=FILTER(Orders!A2:D, Orders!D2:D > 100)` on a sheet of its own, or with a table or a named range.

## How a sheet becomes a table

- The names of the columns come from the header row, and the rows begin below it.
  Rows above it are not shown.
- A column whose header is empty, blank or an error goes by its letters, such as `D`.
  A name that stands twice is numbered: `Total (2)`.
- A column behind the last header is shown only where a value stands in it.
- A row without a value between two others is a row of nulls, and those behind the last filled row are left out.
- Merged cells hold their value in the first cell, and the others are empty.
  A warning counts the merged areas in the rows and the columns shown.
- A table's footer row is left out, and a warning says so.
- Hidden sheets are listed with the status "hidden".
  Hidden and filtered rows and columns are shown like any other.
- Charts and [connected sheets](https://developers.google.com/workspace/sheets/api/guides/connected-sheets) are not listed; the overview counts them.
- A sheet with more than 2,000 columns is read by naming `columns` or `cells`.

## Values

A cell is shown as Google stores or computes it, read by its [number format](https://developers.google.com/workspace/sheets/api/guides/formats).

| In the cell | Shown |
|---|---|
| Nothing | null |
| A text | The text |
| A ticked or empty box | true or false |
| A number, a price, a percent | The number stored: a price of 19.90 is `19.9`, and 25% is `0.25`. The tree's column type says `currency` or `percent`. |
| A date | `2026-12-30`, or `2026-12-30T10:00:00` where it holds a time |
| A date and time | `2026-12-30T10:00:00` |
| A time | `10:00:00`, and below zero `-01:30:00` |
| A date and time whose format shows the time alone, such as `=NOW()` as a time | `2026-12-30T10:00:00` |
| A duration, which is a format with `[h]`, `[m]` or `[s]` | The hours that ran: `36:15:00` |
| An error of a formula | Its word, such as `#DIV/0!`; a warning counts them |
| A formula Google still computes | `Loading...`; a warning counts them |

**A number such as 46021 where a date is expected is a date stored without a date format**: Google Sheets keeps a date as the days since 1899-12-30.
The package does not guess which numbers are dates.
`"show": "text"` answers each cell as Google shows it, and giving the cells a date format in the spreadsheet has the same effect for good.

A sheet stores no time zone, so none is added; the overview shows the one of the spreadsheet.
Cells of one column may differ in type, and each keeps its own.
A picture, a chip or a link shows the value Google states for it, which may be none.

The column types in the tree are sampled from the header row and the 20 rows below it: `mixed` where the cells differ, `empty` where none is filled.

## Paging, and sheets that change

A page is a place in the sheet: the second page of 500 rows begins 500 rows below the header.
People edit while others read, and the API names no version of a spreadsheet.
A row inserted above a page is seen twice, and a deleted one hides a row.
Where the number of rows or columns changed since the first page, the result says so, and so it does where a table or a named range has another place or size.
A header row that changed while a result was read ends it as a failure.
An edit that leaves all of these alone cannot be seen: cells put in between others move the ones below them, and the sheet stays as large as it was.

One run reads at most 40 requests of at most 50,000 cells, about 2,000,000 cells, and then names the rectangle that is left.
Behind the last filled row it looks at three more blocks, and says which rows it found empty.
A request that fails on the way, a used up quota among them, makes the run a failure, also where rows were shown before.

## The reads of a minute

Google allows [60 reads a minute](https://developers.google.com/workspace/sheets/api/limits) for one service account in a project and 300 for the project, at no price.
**All connections with the key of one service account share the 60**, whatever spreadsheet they open.

| Act | Reads |
|---|---|
| Open, Test Connection | 1 |
| The tree | 0, or 1 once a minute has passed |
| The columns of all objects | 1, at most 2 |
| The columns of one object | 0 or 1 |
| Studio's check every 60 seconds | 0 where Google answered within 50 seconds, otherwise 1 |
| A click, a page, "Load more" | 1, and up to 2 more where the sheet, the table or the named range was changed since the names were read |
| The same with `columns` | 1 or 2, and up to 3 more after such a change |
| The overview | 0 or 1 |
| A whole result | 1 for each 50,000 cells, at most 40 |

Names and sampled columns are held for 60 seconds, so a new header shows in the tree after up to a minute.
The place of a table or a named range is compared in each answer with cells, so a row typed below a table is shown at once.

## Errors and the way out

| What it says | What to do |
|---|---|
| The spreadsheet is not shared with this service account | Share it with the address that stands as `client_email` in the key file. |
| The Google Sheets API is not enabled | Enable it in the project of the service account and wait some minutes. |
| Google has suspended the project, or billing is off in it | Look at the project in the Google Cloud console. |
| The token of this key lacks the scope | The same; sharing the spreadsheet does not help. |
| Google refused this for a reason that LibreDB Studio does not know | Check the share first, then the project. |
| Google knows no spreadsheet with this id | Copy the address again. |
| This file is not a Google spreadsheet | Open the Excel file in Google Sheets and choose File, Save as Google Sheets. |
| Google refused the key | Make a new key; the old one or its account may have been deleted. |
| Google refused the sign-in because of its time | Set the clock of the Studio server. |
| Google's reads are used up for this minute | Wait a minute. Nothing is broken. |
| The sheet is no longer there under this name | Refresh the tree. |

Google's own words are never shown or logged, since they can name sheets and the project.

## What was read and not measured

- That a date typed by hand carries a date format.
- Which type and pattern the menu's Duration gives a cell; the package goes by `[h]`, `[m]` or `[s]` in the pattern.
- That a file that is not shared is answered with 403, and an unknown id with 404.
- The form of the answer once the reads of a minute are used up.
- How large and how slow an answer of 50,000 cells is.
- How many characters an id has at most; the package takes 20 to 128.
- That an answer with cells states the tables of its sheet and the named ranges; where it does not, each click on one takes 3 reads.

## The check on Google itself

`bun run live:googlesheets` runs the package on the scripted server.
With `GOOGLESHEETS_LIVE_SPREADSHEET` and `GOOGLESHEETS_LIVE_KEY_FILE` set, and a "yes" typed, it then asks Google the questions above except those of a duration and of the longest id, with about 30 reads and no change to the spreadsheet.
It needs a new spreadsheet, prepared once:

1. Name the first sheet `It's a test!` and paste `tests/live/typed-cells.tsv` into A1.
2. Merge two cells below the pasted rows, hide the fourth column, make rows 20 to 22 a table with a footer, and name `A1:C5` as `test_range`.
3. Add a sheet `Large` with 2,000 rows and `=SEQUENCE(2000,25)` in A1, and an empty sheet that is hidden.
4. Share the spreadsheet with the service account as Viewer.
