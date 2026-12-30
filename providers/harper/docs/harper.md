# Harper

`@libredb/provider-harper` runs SQL on Harper 5 over its operations API, port 9925, and shows its databases and tables.
The package has been run against Harper 5.3.7 and 5.4.6.
A server that says it is older than 5 is refused.

## Connection fields

| Key | What it does |
|---|---|
| `host` | The server; the dialog splits a pasted `https://` address into its parts. |
| `port` | The port of the operations API, default `9925`. Port 9926, which serves applications and REST, is not used. |
| `user`, `password` | A user of Harper. Both are needed. |
| `allowInsecureAuth` | Sends the password without TLS to a host that is not this machine. |

Harper speaks TLS on the port set as `operationsApi.network.securePort`.
Without a certificate of its own it makes one, with an authority of its own, for `127.0.0.1`, `localhost` and `::1` alone: `verify-ca` and `verify-full` work with that authority on the same machine or through a tunnel, and another host name needs its own certificate.
A password goes without TLS only to this machine, through an SSH tunnel, or with `allowInsecureAuth`.
A statement names its database, so there is no field for one.

What a user sees depends on the role:

| Role | What works |
|---|---|
| Super user | Everything below. |
| A role with rights on tables | Those tables, in the tree and in statements, and an overview without the uptime and the memory of the server. |
| A role with a list of `operations` | What the list holds. `sql` is needed for statements, `describe_all` and `describe_table` for the tree and its details, `user_info` and `registration_info` to tell the role and the version. |

Harper says of a table without a right on it that it does not exist, so the message adds that the user may only not see it.

## What it supports

- The tree: databases and tables, with columns, the key and the indexes.
  A table without a type shows each attribute it has met, as `any`.
  The database `system` is not in the answer of Harper, so it is not shown.
- A source: what Harper says of the table, as JSON.
  Harper's SQL has no statement that makes a table.
- Pages, "Load more" and Cancel.
- Edits in the grid, of the rows of one table that Studio finds by a column named `id` or `..._id`.
- Health, an overview, and the 500 largest tables with their size and number of rows.
  Harper counts the rows of every table for this panel, and estimates them where a count takes longer than half a second.

Harper has no foreign keys, no list of running statements, and no plan of a statement.
Its operations that change a table, import or export are not used.
MCP is closed and agent mode reads only the server's health, because only for a super user can the server be told to refuse writes for one statement.

## Statements

The editor sends one `SELECT`, `INSERT`, `UPDATE` or `DELETE` at a time.
A text that holds a second statement is refused before it is sent: Harper would run the first and say nothing of the rest.
The statement is sent without the comments and semicolons around it, and `column IN (value)` with one value as `column = value`, since Harper answers an `IN` of one text with an error.

Harper answers several texts as if they said something else.
The package refuses them before they are sent, and the message says what to write:

- A function that is not on the list below: Harper answers a call of a function it does not know with the argument, so `nosuch(1)` is `1`.
- `LIMIT 0`, and a `LIMIT` below 1: Harper answers every row.
- A whole number that a double does not hold: Harper rounds it.
  In quotes it keeps every digit in an attribute of the type `BigInt`.
- A number such as `1e3`: Harper 5.3.7 reads it as a name.
  `1.0e3` works on both releases.
- On a server older than 5.4, a number closer to zero than `0.000001` or as large as `1.0e21`.
- An `INSERT` without its columns or with `SET`: Harper does not answer it.
- Anything but a name and a comma behind `CONVERT(`: the package sends this function in the documented form alone.
- `DATEDIFF`: Harper works out no value for it, and finds no row by it.
  Write `DATE_DIFF(to, from, 'day')`, which takes the later date first and answers parts of a day too.
- A comment that begins with `/*/`: Harper ends it right there.
- A text that looks like a number, a date with a time zone, `true`, `false` or `null`, behind any comparison but `=`, `IN`, `BETWEEN` and `LIKE`, or behind a `NOT`: Harper compares it as that value, so `code <> '5'` is true for a row that holds the text `5`.
  Write `code NOT LIKE '5'` for the text and `code <> 5` for the number.
- A value in front of `<`, `>`, `<=` or `>=`: Harper 5.3.7 reads `1 < price` as `price < 1`.
- `NOT column IN (values)` and `NOT column BETWEEN a AND b`, also with a function or a sum in the column's place, which Harper reads in its own way.
  Write `column NOT IN (values)` and `column NOT BETWEEN a AND b`.
- On a server older than 5.4, a `NOT` in front of a bracket, an `IF`, a `CASE` or a comparison such as `column = value`.
  Write the opposite: `column <> value`.
- A comparison of a comparison, such as `age > 3 IS TRUE`, `age > 3 <> true` or `(a = 1) = (b = 2)`.
  Compare columns and values alone, and join the comparisons with `AND` and `OR`.
- `IS` in front of anything but `NULL`, `NOT NULL`, `TRUE` and `FALSE`.
  Write `good = false OR good IS NULL` for `good IS NOT TRUE`.
- `NULL` among the values of an `IN`: Harper finds no row by them.
  Write `age IN (1, 2) OR age IS NULL`.
- On a server older than 5.4, a table joined with itself where the `WHERE` compares a column that the `ON` names of the other side, as in `ON a.boss = b.id WHERE a.id > 9`: Harper can lose rows there.
  The same holds where the `SELECT` is ordered by a column that the `WHERE` compares and names that column of both sides, also with a `*`: Harper can answer other rows there.
  Where the `WHERE` and the `ORDER BY` both take it of the first table, the statement is sent.
  Write `a.id + 0 > 9` for a number and `CONCAT(a.name, '') = 'x'` for a text, for which Harper goes by no index.
- A `CASE` inside a `WHERE`, a `HAVING` or an `ON`, and on a server older than 5.4 a comparison inside an `IF` or an `IIF` there: Harper can leave out the rows that the comparison is false for.
  Write the condition with `AND` and `OR`.
- The `ELSE` of a `CASE`: Harper leaves it out and answers no value there.
  Write `IF(condition, value, other value)`.
- `ORDER BY` a name given with `AS`, or the number of a column alone, behind a `WHERE`: Harper can lose the order there.
  Write the column with its table, `ORDER BY dog.name`, or the expression itself, `ORDER BY UPPER(name)`, in front of the other expressions of the list.
- `ORDER BY` an expression, where another one or a `COUNT(*)` without a name stands in front of it in the list: Harper can order by the first one there, with a `WHERE` and without one.
  Write the one to order by in front of the others.
  Behind each further one write its number too: `SELECT LENGTH(name), UPPER(name) FROM shop.dog ORDER BY LENGTH(name), UPPER(name) DESC, 2 DESC`.
- `ORDER BY` an expression that holds a name given with `AS`, or such a name in brackets: Harper can lose the order there.
  Write the column itself in it, `ORDER BY UPPER(dog.name)`.
- `ORDER BY` an aggregate, where the list has an expression, an aggregate of an expression, such as `SUM(price * amount)`, or a `COUNT(*)` without a name, and does not have this aggregate in the same words: Harper can order by another one there.
  Put the aggregate into the list and order by it alone, without brackets around it: `SELECT breed, MAX(age + 1) AS top, COUNT(*) AS n FROM shop.dog GROUP BY breed ORDER BY COUNT(*)`.
  An expression that holds an aggregate, `ORDER BY SUM(price) / COUNT(*)`, is refused there too, unless it is the first expression of the list.
- With a `GROUP BY`, `ORDER BY` a column that the list has more than once, alone or inside an aggregate, as in `SELECT COUNT(breed) AS n, breed`: Harper can order by the other part there.
  Put the column in front of them, and write it in `ORDER BY` as it stands there, with its table or without it: `SELECT breed, COUNT(breed) AS n FROM shop.dog GROUP BY breed ORDER BY breed`.
- `ORDER BY` a name given with `AS` that is the name of a column too, where that column stands in front of it in the list, alone or inside an aggregate, as in `SELECT breed, MIN(age) AS low, MAX(age) AS age`: Harper can order by the other part there.
  Give it a name that no column has.
- In a join, a column without its table, as in `SELECT dog.name, city FROM shop.dog JOIN shop.owner ON dog.owner = owner.id`: Harper can read it from the wrong table.
  Write the table in front of each column, `owner.city`.
  `ORDER BY` takes a name of the list without it.
- `GROUP BY` or `HAVING` with a name given with `AS`: Harper can make one group of all rows, or leave out every row.
  Write the column or the expression itself: `GROUP BY UPPER(name)` and `HAVING COUNT(*) > 1`.
- The same part twice in a `GROUP BY`: Harper answers it with an error.
- Anything in a `HAVING` or an `ON` that "HAVING and ON" below does not list.
- A `RIGHT JOIN` or a `FULL JOIN` behind another join: Harper can put values of another row into the rows that it adds.
  Write it as the first join, or begin with its table and write each join as a `LEFT JOIN`.
- A `CROSS JOIN`: Harper can leave out every row.
  Write a comma, and a condition on the key of each table: `FROM shop.dog AS a, shop.owner AS b WHERE a.id > 0 AND b.id > 0`.
  Without one on a key or on a column with an index, Harper answers the comma with an error.
- A `JOIN` without an `ON`, which is a `CROSS JOIN` too.
- With a `GROUP BY` of an expression, `ORDER BY` the number of an expression: Harper can lose the order there.
  Write the expression itself, `ORDER BY UPPER(name)`.
- A list of values alone, such as `SELECT 1 FROM shop.dog` or `SELECT COUNT(1) FROM shop.dog`, from one table without a `WHERE`: Harper answers no row.
  Write a column of the table beside them, and `COUNT(*)` for `COUNT(1)`.
- With a `GROUP BY`, `ORDER BY` the name or the number of an aggregate, where the `WHERE` names the key or a column with an index: Harper can lose this order too.
  Write the aggregate itself, `ORDER BY COUNT(*) DESC`.
  The package asks for the description of the table before such a statement, and where the server refuses to give it, the statement is sent and its result says what to look for.
  Where the condition names such a column and still does not go by the index, as in `ABS(id) > 1` or in an `OR` with another column, Harper answers the aggregate behind `ORDER BY` with an error.
- `TOP` in a `SELECT` that is read whole (see "Pages and order"): write a `LIMIT` at the end.
- `ORDER BY key DESC` alone, where the `WHERE` compares the key with `<` or `>=`, or with both `>` and `<=`: Harper then puts the row of a bound on the wrong side of it.
  Write the key twice, `ORDER BY id DESC, id DESC`, which asks for the same order.
  The package asks for the key of the table before such a statement, and where the server refuses to say it, the statement is sent and its result says what to look for.
- Any other form of an `UPDATE` or a `DELETE` than the one below.
- A word of SQL used as a name without backticks, such as `value`, `order`, `first` or `path`.
- A `SELECT` inside a statement, `UNION`, `SELECT ... INTO`, `WITH`, `SUM(...) OVER` and a table in brackets.
- `attribute->name`: write `SEARCH_JSON('name', attribute)`.
  The first argument of `SEARCH_JSON` stands in quotes.
- Square brackets around a name: `data.[ASSERT]` of Harper's documentation is written as ``data.`ASSERT` ``.
- A backslash in front of a quote, parameters, and signs that Harper's documented SQL does not use.

A name with a space, a dot or a word of SQL stands in backticks: ``SELECT `on` FROM `my data`.`a.b` ``.
`key`, `open`, `close` and `separator` need none in lower case, and need them in capitals.
A column named `true`, `false`, `null`, `curdate`, `current_date` or `current_timestamp`, in any case, needs them too: without them the word is the value.
A text with a quote inside it stands in single quotes, with that quote twice.
To a server older than 5.4 the package sends such a text only as a whole value of an `INSERT` or of a `SET`.
Harper compares names by case, and answers rows without a member for an attribute they do not have.
The result names the columns that the statement asks for and no row of the page holds.
What a `SELECT` names beside a `*` can stand in front of it in the result, under its own name.
In a join it can take the name from the column of the `*`: `SELECT dog.*, owner.name` then answers the owner as `name` and the dog as `name1`, and the result says so.
Write `owner.name AS owner_name`.
Two columns of one name are one in the answer, and so can be two expressions without a name, such as `UPPER(name)` and `LENGTH(name)` in one list.
An order by one of them can be lost with it.
The result says that a column is missing, and the package refuses such a list beside a `*` and in a `DISTINCT`, where the result cannot tell.
Each has a column of its own once it has a name of its own with `AS`.
Harper itself names an expression without one, such as `undefined` for `age * 3`, and two of these can stand in another order in the result.

### HAVING and ON

Harper can lose groups by a condition in a `HAVING`, and rows by one in an `ON`, and says nothing of it.
So both hold only the forms whose answers were compared with another database, and any other form is refused with what to write.

A `HAVING` holds terms joined with `AND` and `OR`, with or without brackets.
A term compares one of these with a value, by `=`, `<>`, `!=`, `<`, `<=`, `>`, `>=`, `BETWEEN` or `IN`:

- `COUNT(*)`, `COUNT(DISTINCT column)`, or the `COUNT`, `SUM`, `AVG`, `MIN` or `MAX` of a column of numbers, with a number.
  Of a column of `true` and `false`, a `SUM` has no value where no `WHERE` goes by an index, and a `MIN` or a `MAX` is never equal to 1 or 0, so the group is left out;
- the `MIN` or the `MAX` of a column with a text, `true` or `false`, where the statement has a `WHERE`.
  Without one Harper leaves out every group, so add a condition on the key of the first table that each of its rows meets, `WHERE id > 0`.
  Behind any `WHERE` the result says what to look for;
- a column that the `GROUP BY` holds alone, and in a join nothing else, with a number, a text, `true` or `false`.

Write a condition on the rows into the `WHERE`: `WHERE YEAR(born) > 2015 GROUP BY YEAR(born)`.

An `ON` holds `dog.owner = owner.id`, a column of the joined table and one of a table in front of it, or several of these joined with `AND`.
Beside them it can hold, also joined with `AND`:

- a column and a value, by the same comparisons, as in `owner.age > 30` or `owner.city IN ('Oslo', 'Lyon')`;
- `NOT owner.city IS NULL`, which is how to write `IS NOT NULL` there.

Beside a `JOIN`, write any other condition into the `WHERE`.
Beside a `LEFT JOIN` or a `RIGHT JOIN`, write an `OR` of one column as an `IN`.

### UPDATE and DELETE

A condition can find more rows than it names where Harper compares in its own way, and a changed or deleted row does not come back.
So an `UPDATE` and a `DELETE` have one form, which was compared with the rows it names on both releases:

```sql
UPDATE shop.dog SET name = 'Rex', age = 3, owner = NULL, nick = name WHERE id = 1 AND age = 2
DELETE FROM shop.dog WHERE name IN ('Rex', 'Ada')
DELETE FROM shop.dog WHERE age > 12
```

- Behind `SET` stands `column = value` or `column = other_column`, with a comma between two of them.
  The other column stands without backticks, so one whose name needs them is not copied this way.
- Behind `WHERE` stands `column = value` or `column IN (values)`, with `AND` between two of them and each column once.
- The key is not set, with or without a `WHERE`: `INSERT` a row with the new key and `DELETE` the old one.
- An `IN` names each value once.
- Every column of the statement is one that Harper lists for the table, in the same case.
  An `UPDATE` may set one that is new.
- `<`, `>`, `<=` or `>=` stands alone, and compares a column of the type `Int`, `Long` or `Float` with a number.
- A value is a number, a text, `TRUE`, `FALSE` or, behind `SET`, `NULL`.

The value has to fit the type of its column: a number for `Int`, `Long` and `Float`, a text for `String` and `ID`, `TRUE` or `FALSE` for `Boolean`.
A column of another type is compared only where it is a key of the type `BigInt` or `Any`.
The condition of a `BigInt` key stands alone, and so does one that compares a key with a text such as `'true'` or `'null'`.
In a table without types every value may be compared with `=`, and texts with `IN`.
`IN` takes no text that looks like a number, a date with a time zone, `true`, `false` or `null`, and `=` takes the last three for the key alone.
A key of the type `Any` is compared with none of these texts.
An empty text is compared with neither a key nor an `ID`, and a key with no text longer than 256 characters.
The package asks Harper for the types before it sends the statement, so the role has to be allowed to describe the table.
An `UPDATE`, and a `DELETE` with a `WHERE`, write the table as `database.table`.

Everything else is refused before it is sent, `OR`, `NOT`, `<>`, `LIKE`, `IS NULL`, functions and sums among it.
Find those rows with a `SELECT` and write them by their key.
In a table whose key is not of the type `Int`, `Long`, `Float`, `String` or `ID`, and in one without types, one row may have the key `5` and another the key `'5'`.
There a write with a negative number, or without a condition on a column that has an index, names the row by its key alone.
A write without a `WHERE` is meant for every row, but Harper may leave out one of two such rows.
`COUNT(*)` and a `SELECT` with neither a condition nor an `ORDER BY` on the key leave out the same ones, so compare the number of changed rows with what `SELECT * FROM table ORDER BY key` answers.
The result of such a write says this where the key may be a number or a text, and where no row was changed.
In a table whose key is named like a word of SQL, such as `True`, or holds a space, Harper may answer a write with an error or change nothing, and the result then says so.

In a table without types `=` and `IN` may also find a row whose list holds the value, since Harper has each element of a list in its index.

### What a SELECT compares in its own way

- `<` and `>` compare values of every type: `true` and `false` come before each number and a number before each text, so `price > 0` also answers a row whose price is a text.
  A row that holds a list is answered once for each element that fits.
- An attribute of the type `Date` is compared with a number of milliseconds, as in `born > 1672531200000`.
  `=` and a date in quotes find the right rows only where the attribute has an index, and `<` and `>` do not by a key of this type.
- `= 'true'` also answers a row that holds the value `true`, and `IN (1, 2)` one that holds the text `1`.
- `=` on a column with an index also answers a row whose list holds the value.
- A `NOT` in front of a condition can also answer rows whose value is null, as `NOT LIKE` and `NOT BETWEEN` can.
  `<>` and `NOT IN` do not.
- `ORDER BY` puts null where 0 and an empty text stand, so behind the negative numbers, unless the `WHERE` goes by an index: then null is the lowest value.
- An expression over a null can have a value, also in the order, in a `DISTINCT` and in a group.
  A number can be 0 there, as in `-age`, `ABS`, `CEIL`, `FLOOR`, `SQRT`, `CAST(age AS INT)` and `CONVERT(INT, age)`, and `EXP` is 1.
  A text can be empty or hold `NULL`, `null` or `undefined`, as in `UPPER`, `LOWER`, `REPLACE` and `CAST(age AS VARCHAR(5))`, and `CONCAT` and `||` pass over the null.
  A `NOT` of it is true.
  `REGEXP_LIKE` is false, `YEAR` can be 1970, and `DATE_DIFF` can count from the present time.
  The row of an outer join that has no partner holds such nulls too.
  Write `IF(age IS NULL, NULL, CAST(age AS INT))` where the null has to stay one.
- In an outer join, `GROUP BY` and `DISTINCT` can answer null twice: once for the rows without a partner and once for those whose value is null.
  Write `GROUP BY COALESCE(owner.city, '-')`, with the same expression in the list.
  The result says so where it can be.
  A `HAVING` and a `LIMIT` take the two for two groups, so `HAVING COUNT(*) > 10` can leave out both, and the first of `ORDER BY n DESC LIMIT 1` can be another one.
  A `DISTINCT` can answer null for an empty text there, or an empty text for null: write it as a `GROUP BY`.
  A `DISTINCT_ARRAY` can hold null twice there.
- `GROUP BY` and `DISTINCT` make one of a null and the text `null` where no `WHERE` goes by an index, on 5.3.7 and 5.4.6.
  Add a condition on the key, `WHERE id > 0`, and they stay two.
- An `ON` that compares two columns puts a row whose value is null beside each row of the other table whose value is null or missing too, so `ON dog.city = shop.city` can answer more rows, and a higher `COUNT(*)`, than there are pairs with the same city.
  Where neither column is a key, write `ON dog.city = shop.city AND NOT dog.city IS NULL`.
- `MIN` and `MAX` of a text, or of `true` and `false`, can have no value where no `WHERE` goes by an index, and the result then says so.
  Add a condition on the key of the first table that each of its rows meets, `WHERE id > 0`, and ask for a `COUNT(DISTINCT ...)` in a `SELECT` of its own.
  In a join that is enough where the `ON` names the key of each joined table, or a column of it with an index, as in `FROM shop.dog JOIN shop.owner ON dog.owner_id = owner.id`.
  Any other `JOIN` takes a condition on the key of each table, `WHERE dog.id > 0 AND shop.id > 0`, and a `LEFT JOIN` needs that index.
  Write a `RIGHT JOIN` as a `LEFT JOIN`.
- `MIN` and `MAX` of numbers can pass over a 0 that stands behind a null, where no `WHERE` goes by an index: of the ages null, 0 and 2 the `MIN` is then 2, and of null and 0 it is null.
  The same conditions and the same index help here too.
  Beside a negative number in the `HAVING`, as in `HAVING MIN(age) > -1`, the group can be left out behind that condition too: leave the `HAVING` out there and read the `MIN` in the list.
  The result says so where the statement has no `WHERE`, and for a join where neither of these goes by an index, but not for the key of one table, which holds no null.
- `/` keeps the fraction of two whole numbers, so `7 / 2` is 3.5.
- `IS TRUE` finds the value `true` and the number 1, and `IS FALSE` finds `false` and 0.
- `ROUND` of a negative half goes up, so `ROUND(-4.5)` is -4.
- `ORDER BY` an aggregate that is written out, `ORDER BY COUNT(*)`, is answered with an error where no `WHERE` goes by an index and the list has no expression and no `COUNT(*)` without a name.
  Give it a name and order by that: `SELECT breed, COUNT(*) AS n FROM shop.dog GROUP BY breed ORDER BY n DESC`.
- A name given with `AS` that is also the key or a column of the `GROUP BY`: Harper can order by that column, so give the other one a name of its own.
  With a `*` in the list this goes for every column of the table, and the result says so.
- A number in brackets, `ORDER BY (1)`, is a constant and no column: it orders nothing, or Harper answers it with an error.
- `SELECT *` with an `ORDER BY` on another column than the key can be answered with an error where a column of the table has a blank or a hyphen in its name: name the columns in place of the `*`.
- An aggregate over no row is 0 in one place and null in another: `SUM(age)` is null behind a condition that goes by an index and 0 behind any other one, and `COUNT(IF(...))` has no value at all.
- On Harper 5.3.7 `<` or `<=` on a column with an index may, beside another condition, also answer rows whose value is null.
- On Harper 5.3.7 `IS NULL` leaves out a row without the attribute.

### Functions

These functions are sent:

`ABS`, `ARRAY`, `AVG`, `CAST`, `CEIL`, `COALESCE`, `CONCAT`, `CONCAT_WS`, `CONVERT`, `COUNT`, `CURRENT_DATE`, `CURRENT_TIME`, `CURRENT_TIMESTAMP`, `DATE`, `DATE_ADD`, `DATE_DIFF`, `DATE_FORMAT`, `DATE_SUB`, `DAY`, `DAYOFWEEK`, `DISTINCT_ARRAY`, `EXP`, `EXTRACT`, `FLOOR`, `GEOAREA`, `GEOCIRCLE`, `GEOCONTAINS`, `GEOCONVERT`, `GEOCROSSES`, `GEODIFFERENCE`, `GEODISTANCE`, `GEOEQUAL`, `GEOLENGTH`, `GEONEAR`, `GET_SERVER_TIME`, `GETDATE`, `GROUP_CONCAT`, `HOUR`, `IF`, `IFNULL`, `IIF`, `INSTR`, `LEN`, `LENGTH`, `LOWER`, `MAD`, `MAX`, `MEAN`, `MEDIAN`, `MIN`, `MINUTE`, `MODE`, `MONTH`, `NOW`, `NULLIF`, `OFFSET_UTC`, `PROD`, `RANDOM`, `REGEXP_LIKE`, `REPLACE`, `ROUND`, `SEARCH_JSON`, `SECOND`, `SQRT`, `SUBSTRING`, `SUM`, `TRIM`, `UPPER` and `YEAR`.

### Pages and order

A `SELECT` of plain columns of one table, with nothing behind it but a `LIMIT`, is sent with an `ORDER BY` on the table's key.
Without one Harper reads the whole table into its memory first: 611 ms and not 5 ms for 51 of 200,000 rows on 5.4.6.
Such a table is written as `database.table`, and its key is asked for once before each run.
A `SELECT` with a condition, a join or an order of its own keeps the order it says.

Harper answers an `OFFSET` behind the last row with rows that are not of the result, so the package sends none of its own.
The result of a statement that is sent with an `OFFSET` says so.
Each page is asked for with the rows in front of it, which are dropped here, so a late page of a large result costs as much as all pages before it.

Harper cuts some statements to their `LIMIT` before it orders their rows or drops the ones that are there twice.
It works out an aggregate inside an expression, such as `ROUND(AVG(age), 1)`, from as many rows as the `LIMIT` says.
So a `SELECT DISTINCT`, one that has such an expression without a `GROUP BY`, and one that orders by an expression, by a column that has a name given with `AS` in its list or by a name with a comma, is sent without a `LIMIT` or an `OFFSET`, its own included, and the package applies them to the rows it reads.
Every page of such a statement reads the whole result, within the limits below.
Where that is too much, narrow it with a `WHERE`, or write the number of the column too, `ORDER BY name, 1`, which Harper orders right with a `LIMIT`; a `DISTINCT` can be written as a `GROUP BY`.
A join and a `GROUP BY` without `DISTINCT` are right with a `LIMIT` and keep it.

### Which engine answers

Harper has two engines for SQL and picks one for each statement.
`LIKE` minds the case of letters on one of them and not on the other, so the same condition can find other rows once another one stands beside it.
A `SELECT` without an index on what its condition asks for reads the whole table.

### Cancel and time

Harper has no way to stop a statement.
Cancel ends the waiting for a read at once, and the server goes on with it.
A write that was not sent yet never is.
One that was sent is carried out whoever waits for it, so Cancel waits up to 5 seconds for its answer and then says what is known: that it was carried out, what Harper refused, or that it may have been carried out.
The same holds at the end of a statement's time and where a connection breaks.
No request is ever sent twice, so a statement that is told as open is to be looked up before it is run again.

## What the values mean

- A missing attribute and one that is null are both shown as null: Harper's answer does not tell them apart.
- A `BigInt` keeps every digit.
  One outside 64 bits is shown as text.
  `SUM` of such values is rounded by the server.
- A condition on a `BigInt` attribute finds a row only where the attribute is indexed and the value is in quotes.
  Without an index `=` found no row on either release, not even for a small number.
- A number written in quotes is a text in a table without a type.
  A key is a number or a text there, so `WHERE id = '1'` does not find the number 1.
- A date is a text such as `2026-12-29T10:11:12.345Z`.
- An attribute of the type `Bytes` arrives as bytes, and one of the type `Blob` as text.
- A list or an object is shown as JSON.
  A row that is too large to be taken apart is shown with its values as the text Harper sent, and the result says so.
- An edit in the grid is refused, and nothing is sent, in a column whose loaded page holds a list, an object or bytes, which Harper's SQL cannot write, or values of more than one kind.
  Write such a value with an `UPDATE` of your own.
- The grid writes a number, `true` or `false` where the rows of the page hold nothing else in the column, and a text elsewhere, so also where they hold only nulls.
  The page that was loaded last decides for the rows above it too.
- In a table without types a value that is not a plain number, such as `.5`, `+5` or `1e3`, is stored as a text from the grid, also in a column of numbers.
- A key of the type `BigInt` that was written in quotes is stored as a text, and no condition finds its row.
  On Harper 5.3.7 the same was seen of the key `-9223372036854775808`.
  One beyond 2^53 that was stored as a double may be shown with digits that do not find it.
- An `INSERT` or `UPDATE` with an attribute the table does not have adds it.
- An `INSERT` of a key that is there leaves that row out, and the result says how many were.

## Read-only connections

With Read-only on, the package sends only a `SELECT`.
For a super user the server holds a second lock: each statement is sent with the request to run it as a role that may only read the tables it names, and Harper refuses a write under it.
The connection is refused where the server does not heed that request.
On such a connection a table is written as `database.table`, and the database `system`, which holds Harper's users and roles, is not read.

Any other user is held by the role alone, since only a super user may send that request.
Test Connection says where the role of a read-only connection may write.

## Limits

- A result is read whole, since Harper has no cursor: at most 32 MiB, 500,000 rows and objects, 2,000,000 values and 5,000,000 cells, empty ones counted.
  The rows of the pages in front of the one shown count too.
- A value holds objects up to 64 levels deep.
- A statement takes up to 1 MiB.
- Columns are read for the first 10,000 tables of a database at once, and the tree's answer takes up to 16 MiB.
- A text of the server that is longer than 65,536 characters is not quoted in a message, and one longer than 2,000 is cut.
- A request of the tree or a panel may take 30 seconds, and an open 10.
- 6 reads and 2 writes are open at once; a further one waits within its own time.

## Measured against live servers

`bun run live:harper` installs the npm package `harper` of each release the manifest names as tested into the official Node.js image, compares its integrity, and checks the built bundle under Bun and under Node.js: every type of value, four roles, TLS with the authority of the server and with another one, the pages of 5,000 rows, a read-only super user, each form of a write that is sent and texts that stand for those that are not, and each order in which a statement can be stopped, by what the server holds afterwards.
It also asks the SQL parser of the server what it reads in the texts that pass this package, of 500,000 put together at random, and compares that with what the package read.
Its `--capture` option writes the answers the tests replay.
The answers of about 880,000 `SELECT` statements were compared whole with those of SQLite, on both releases and through this package: the rows, the value in each column, the number of groups, and the order where one is asked for.
They read one to three tables of at most 26 rows whose columns have types, with these parts, each two of them together and more at random:

- one table, or `JOIN`, `LEFT JOIN`, `RIGHT JOIN`, a comma and a table joined with itself, with and without an index;
- columns, `*`, names given with `AS`, sums, comparisons, `CASE`, `IF`, `CAST`, `CONVERT`, and the usual functions of numbers and texts;
- a `WHERE` of up to two conditions with `=`, `<>`, `<`, `>`, `IN`, `BETWEEN`, `LIKE`, `IS`, `NOT`, `AND` and `OR`;
- `GROUP BY` of up to two parts, each term of a `HAVING` and of an `ON` that the package sends, with nulls on both sides of an `ON`, and the aggregates `COUNT`, `SUM`, `AVG`, `MIN`, `MAX`, `MEDIAN`, `PROD`, `GROUP_CONCAT` and `ARRAY`;
- `DISTINCT`, `TOP`, `ORDER BY`, `LIMIT`, `OFFSET` and the pages of Studio.

What was still different is refused, said in the result, or stands in this document.
A `SELECT` with anything else in it was not compared, and Harper can answer it in a way that nobody has looked at.
Its result names what was not compared: the functions outside the ones above, such as `MODE`, `MAD`, `SEARCH_JSON`, the `GEO` functions and `NOW`, and `REGEXP`, `ANY`, `ALL`, `!==`, `==`, `||`, `ILIKE`, `GLOB`, `ESCAPE`, `NULLS FIRST`, `NULLS LAST`, `COLLATE`, `FETCH`, `PERCENT`, `UNIQUE`, `USING`, `FULL OUTER JOIN`, `NATURAL JOIN`, more arguments than a function takes above, a `SUBSTRING` from a place that is no number from 1 on, which Harper can count from the end, a `CAST` to another type than `INT` and `VARCHAR`, and four tables or more.
Tables without types and large tables were not compared either, and no result says so.
Check such a statement against rows you know before you rely on it.

Not measured: several nodes with replication, 10,000 tables, records that expire, relationships, vectors, and Harper's cloud.

## Security notes

- The password is sent with each request, so it needs TLS outside this machine.
- The password and the header made of it are kept out of every message, also where a server repeats them.
- A redirect is refused, so a request goes to the configured host alone.
- No text of a statement is written to a log by the package.
  Harper itself writes each statement with its values into its log at the level `info`.
