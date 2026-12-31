/**
 * The names that may stand in front of a round bracket in a text this package takes for a read: the functions of the
 * server that change nothing and reach nothing outside it, and the words of the grammar.
 *
 * Any other name may be a function somebody stored, and those may do anything. So the lists are closed: a name that a
 * later release brings is not a read until somebody looked at it.
 * They follow the SQL reference of InterSystems IRIS 2026.3. What it has and is not here: EMBEDDING asks another
 * service, PREDICT and PROBABILITY run a trained model, SEARCH_INDEX calls a method of an index's class, and %OBJECT
 * opens a stream on the server.
 */

/** The functions that read, sorted. Behind FROM each of these names may be a query somebody stored (read-only.ts). */
export const READING_FUNCTIONS: readonly string[] = Object.freeze(
  `$EXTRACT $FIND $JUSTIFY $LENGTH $LIST $LISTBUILD $LISTDATA $LISTFIND $LISTFROMSTRING $LISTGET $LISTLENGTH $LISTSAME
$LISTTOSTRING $PIECE $TRANSLATE $TSQL_NEWID %ALPHAUP %DLIST %EXACT %EXTERNAL %INTERNAL %MINUS %MVR %ODBCIN %ODBCOUT
%OID %PLUS %SQLSTRING %SQLUPPER %STRING %TRUNCATE %UPPER ABS APPROX_COUNT_DISTINCT ASCII AVG CAST CEILING CHAR
CHARACTER_LENGTH CHARINDEX CHAR_LENGTH COALESCE CONVERT COUNT CUME_DIST CURRENT_TIME CURRENT_TIMESTAMP DATALENGTH DATE
DATEADD DATEDIFF DATENAME DATEPART DATE_TRUNC DAY DECODE DEGREES DENSE_RANK FIRST_VALUE FLOOR GETDATE GETUTCDATE
GREATEST HASHBYTES HOUR IFNULL INSTR ISNULL ISNUMERIC JSON_ARRAY JSON_ARRAYAGG JSON_OBJECT LAG LAST_DAY LAST_IDENTITY
LAST_VALUE LCASE LEAD LEAST LEFT LEN LENGTH LIST LOWER LPAD LTRIM MAX MIN MINUTE MOD MONTH NOW NTH_VALUE NTILE NULLIF
NVL PERCENT_RANK POSITION POWER RADIANS RANK REPEAT REPLACE REPLICATE REVERSE RIGHT ROUND ROW_NUMBER RPAD RTRIM SECOND
SIGN SPACE SQRT SQUARE STDDEV STDDEV_POP STDDEV_SAMP STR STRING STUFF SUBSTR SUBSTRING SUM TO_CHAR TO_DATE TO_NUMBER
TO_POSIXTIME TO_TIMESTAMP TO_VECTOR TRIM UCASE UNIX_TIMESTAMP UPPER USER VARIANCE VAR_POP VAR_SAMP VECTOR_COSINE
VECTOR_DOT_PRODUCT XMLAGG XMLCONCAT XMLELEMENT XMLFOREST YEAR`.split(/\s+/),
);

/**
 * The functions that read and are the server's own only as `{fn NAME(...)}`, sorted: without the braces a function
 * somebody stored may have the name.
 */
export const ESCAPED_FUNCTIONS: readonly string[] = Object.freeze(
  `ACOS ASIN ATAN ATAN2 CONCAT COS COT CURDATE CURTIME DATABASE DAYNAME DAYOFMONTH DAYOFWEEK DAYOFYEAR EXP LOG LOG10
MONTHNAME PI QUARTER SIN TAN TIMESTAMPADD TIMESTAMPDIFF TRUNCATE WEEK`.split(/\s+/),
);

/** The one function with a schema in front that reads. */
export const READING_WITH_SCHEMA = "%SYSTEM_SQL.DEFAULTSCHEMA";

/** The words of the grammar a bracket follows, each reserved, so the server looks for no function of that name. */
export const RESERVED_WORDS: readonly string[] = Object.freeze(
  `%AFTERHAVING %FOREACH %INLIST %MATCHES %PARALLEL %STARTSWITH ALL AND ANY AS BETWEEN BIT BY CASE CHARACTER DEC DECIMAL
DISTINCT DOUBLE ELSE ESCAPE EXCEPT EXISTS FETCH FLOAT FROM HAVING IN INT INTEGER INTERSECT JOIN LIKE NCHAR NOT NUMERIC ON
OR REAL SELECT SOME THEN TIME TOP UNION USING VALUES VARCHAR WHEN WHERE`.split(/\s+/),
);

/** The types that are no reserved words, so a bracket may follow one only behind the AS of a CAST. */
export const TYPES: readonly string[] = Object.freeze(
  "BINARY DATETIME DATETIME2 NUMBER NVARCHAR POSIXTIME RAW TIMESTAMP VARBINARY VARCHAR2 VECTOR".split(" "),
);
