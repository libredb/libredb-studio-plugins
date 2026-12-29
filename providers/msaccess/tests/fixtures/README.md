# Sample files

Each file is compressed with gzip, and `tests/helpers/fixtures.ts` unpacks it into a temporary folder.
None of them holds data of a person.
The SHA-256 is that of the unpacked file.

## Written for this package

`Fixture.java` writes them with [jackcess](https://github.com/spannm/jackcess) 5.3.0, which is under the Apache License 2.0 and is not part of this repository.
No test runs it.
To write one again, take `io.github.spannm:jackcess:5.3.0` from Maven Central (SHA-256 `57a4c2106117017c634c1ad9a32216fc79f973ca72abfb927f9421ffaf5ad8dc`) and run it with Java 17:

```bash
java -cp jackcess-5.3.0.jar Fixture.java orders-2019.accdb V2019
java -cp jackcess-5.3.0.jar Fixture.java orders-2003.mdb V2003
java -cp jackcess-5.3.0.jar Fixture.java many-rows.accdb many
java -cp jackcess-5.3.0.jar Fixture.java long-values.accdb long
```

A file holds the time it was made at, so its SHA-256 is another one each time.

| File | What it holds | SHA-256 |
|---|---|---|
| `orders-2019.accdb` | orders and customers, every type, rows older than their columns, deleted and moved rows, relationships, a linked table, a calculated column | `f607885beaa8c24e9f96d2d6dc59ae3d717c0f22e0f86a785660246f25cbfe2e` |
| `orders-2003.mdb` | the same without what came later | `9c94455e560ab1d16760b6cf669afd480861d20906a26e3e430bd767e9d4b3fe` |
| `many-rows.accdb` | one table with 200,000 rows | `b86aecde249c8eb513f3ad23dc1baec0f9f7bb4f44103c73eab99c50a8f745a6` |
| `long-values.accdb` | three binary values of 11 MiB and a text of 7,500,000 characters | `e9263c23907897bbcbd255228ea7a9c2ea43f81df5748bfb707a8cc911c4f874` |

## From jackcess

Under the Apache License 2.0, `LICENSE-jackcess.txt`, unchanged.
They are from [spannm/jackcess](https://github.com/spannm/jackcess) at commit `d49bff0c1bf3dedb4d8a18c4c9558a1b380f2fb3`, in `src/test/resources/data/`.

| File | There | What it holds | SHA-256 |
|---|---|---|---|
| `access-97.mdb` | `V1997/common1V1997.mdb` | a file of Access 97 | `27788b47e17412427830e80c2cb69366885aa11b12c61422de73029194bef135` |
| `access-97-deleted.mdb` | `V1997/delV1997.mdb` | deleted rows | `65c8fa3d21fe5531d06ad6a0b9939374088496743b62eecda5a06ac6c84409dd` |
| `access-97-moved.mdb` | `V1997/overflowV1997.mdb` | rows that were moved to another page | `6d86c9ae5577c2425b60fe60683122653f68a7b88fff06ab0b9c9fe8af3624fe` |
| `odbc-link.accdb` | `V2007/linkedOdbcV2007.accdb` | a link over ODBC; the password in its text is a made-up one | `2cbdbc499963696926631a6dcb3e6e7a09c5f6731975205fc1d69a53ac43ff3b` |
| `calculated.accdb` | `V2010/calcFieldV2010.accdb` | calculated columns | `bf95642c1e661b7fb7f615124bbb8dcc614c539fff080947ae24a1e3d6ea07dd` |
| `several-values.accdb` | `V2010/complexDataV2010.accdb` | attachments and several values in one cell | `c9707ec54fd4f712c74ee3638963ad203fc60340f5bb7ad0c86bc2878a91e6df` |
| `extended-dates.accdb` | `V2019/extDateV2019.accdb` | the extended date beside the older one | `bb6d7af8e5275c1143b5f68447b2f96bd11e460fbec6856de7b3e339ccb53cf6` |

## From mdb-reader

Under the MIT licence, `LICENSE-mdb-reader.txt`, unchanged.
They are from [andipaetzold/mdb-reader](https://github.com/andipaetzold/mdb-reader) at commit `673632a1185d563b256009a88d9f158dc6982441`, in `test/password/data/`.
The password of both is `password`.

| File | There | SHA-256 |
|---|---|---|
| `password.mdb` | `V2003_with-password.mdb` | `cf40a090c46620f6cc7d045dd3764f0aa527cba89493cfc3fd71792391b4d7b2` |
| `password.accdb` | `V2010_with-password.accdb` | `03566c5aec35394a293ce5cdb400cb931b3ef3bb7f303bb202810209d00a655e` |
