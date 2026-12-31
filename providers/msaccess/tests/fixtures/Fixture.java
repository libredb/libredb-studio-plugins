// Writes the package's own fixtures with jackcess 5.3.0. No test runs it; README.md beside it says how to.
// usage: java -cp jackcess-5.3.0.jar Fixture.java <file to write> <V2019|V2003|many|long>
import io.github.spannm.jackcess.*;
import java.math.BigDecimal;
import java.nio.file.Path;
import java.time.LocalDateTime;
import java.util.*;

public class Fixture {
  static final byte[] BYTES = {0, 1, (byte) 255};

  static ColumnBuilder column(String name, DataType type) {
    return DatabaseBuilder.newColumn(name, type);
  }

  public static void main(String[] args) throws Exception {
    if (args[1].equals("many")) {
      many(args[0]);
      return;
    }
    if (args[1].equals("long")) {
      longValues(args[0]);
      return;
    }
    boolean newest = args[1].equals("V2019");
    var format = Database.FileFormat.valueOf(args[1]);
    try (Database db = DatabaseBuilder.newDatabase(Path.of(args[0])).withFileFormat(format).create()) {
      orders(db, newest);
      types(db, newest);
      grown(db);
      changed(db);
      Table quoted = DatabaseBuilder.newTable("Say \"hi\" \\ 'now'").addColumn(column("A \"b\"", DataType.TEXT)).toTable(db);
      quoted.addRow("one");
      DatabaseBuilder.newRelationship("Customers", "Orders").addColumns("Id", "Customer").withReferentialIntegrity().toRelationship(db);
      DatabaseBuilder.newRelationship("Customers", "Grown").addColumns("Id", "Id").toRelationship(db);
      db.createLinkedTable("Elsewhere", "/srv/other.accdb", "Table1");
    }
  }

  /** 600 orders of three customers, over more than one answer of the reader. */
  static void orders(Database db, boolean newest) throws Exception {
    Table customers = DatabaseBuilder.newTable("Customers")
        .addColumn(column("Id", DataType.LONG).withAutoNumber(true)).addColumn(column("Name", DataType.TEXT))
        .addIndex(DatabaseBuilder.newPrimaryKey("Id")).toTable(db);
    for (String name : List.of("Ada", "Çağrı", "O'Neil")) customers.addRow(Column.AUTO_NUMBER, name);
    TableBuilder builder = DatabaseBuilder.newTable("Orders")
        .addColumn(column("Id", DataType.LONG).withAutoNumber(true)).addColumn(column("Customer", DataType.LONG))
        .addColumn(column("Placed", DataType.SHORT_DATE_TIME)).addColumn(column("Amount", DataType.MONEY))
        .addColumn(column("Paid", DataType.BOOLEAN)).addColumn(column("Ref", DataType.GUID))
        .addColumn(column("Note", DataType.MEMO)).addColumn(column("Weight", DataType.DOUBLE))
        .addIndex(DatabaseBuilder.newPrimaryKey("Id"));
    if (newest) {
      builder.addColumn(column("Total", DataType.DOUBLE).withCalculated(true)
          .withProperty(PropertyMap.EXPRESSION_PROP, DataType.MEMO, "[Weight]*2")
          .withProperty(PropertyMap.RESULT_TYPE_PROP, DataType.BYTE, DataType.DOUBLE.getValue()));
    }
    Table orders = builder.toTable(db);
    for (int i = 0; i < 600; i++) {
      Object[] row = new Object[newest ? 9 : 8];
      row[0] = Column.AUTO_NUMBER;
      row[1] = i % 3 + 1;
      row[2] = LocalDateTime.of(2026, 1, 1, 0, 0).plusHours(i);
      row[3] = BigDecimal.valueOf(i * 10001L, 4);
      row[4] = i % 2 == 0;
      row[5] = String.format("{12345678-90AB-CDEF-1234-%012X}", i);
      row[6] = i == 5 ? "x".repeat(50000) : i % 100 == 99 ? null : "note " + i;
      row[7] = i / 4.0;
      orders.addRow(row);
    }
  }

  /** The least, the greatest and an everyday value of each type, and a row of none. */
  static void types(Database db, boolean newest) throws Exception {
    TableBuilder builder = DatabaseBuilder.newTable("Types")
        .addColumn(column("Row", DataType.TEXT).withLengthInUnits(10)).addColumn(column("Flag", DataType.BOOLEAN))
        .addColumn(column("Byte", DataType.BYTE)).addColumn(column("Short", DataType.INT))
        .addColumn(column("Long", DataType.LONG)).addColumn(column("Single", DataType.FLOAT))
        .addColumn(column("Double", DataType.DOUBLE)).addColumn(column("Money", DataType.MONEY))
        .addColumn(column("Decimal", DataType.NUMERIC).withPrecision(28).withScale(10))
        .addColumn(column("Whole", DataType.NUMERIC).withPrecision(28).withScale(0))
        .addColumn(column("Moment", DataType.SHORT_DATE_TIME)).addColumn(column("Guid", DataType.GUID))
        .addColumn(column("Text", DataType.TEXT).withLengthInUnits(255)).addColumn(column("Memo", DataType.MEMO))
        .addColumn(column("Binary", DataType.BINARY).withLength(16)).addColumn(column("Ole", DataType.OLE));
    if (newest) builder.addColumn(column("Big", DataType.BIG_INT)).addColumn(column("Exact", DataType.EXT_DATE_TIME));
    Table types = builder.toTable(db);
    add(types, newest, "least", false, 0, -32768, Integer.MIN_VALUE, -1.5f, -Double.MAX_VALUE,
        new BigDecimal("-922337203685477.5808"), new BigDecimal("-123456789012345678.0123456789"),
        new BigDecimal("-1234567890123456789012345678"), LocalDateTime.of(100, 1, 1, 12, 45),
        "{00000000-0000-0000-0000-000000000000}", "", "", new byte[0], new byte[0], Long.MIN_VALUE,
        LocalDateTime.of(1, 1, 1, 0, 0));
    add(types, newest, "greatest", true, 255, 32767, Integer.MAX_VALUE, 0.1f, Double.MAX_VALUE,
        new BigDecimal("922337203685477.5807"), new BigDecimal("123456789012345678.0123456789"),
        new BigDecimal("1234567890123456789012345678"), LocalDateTime.of(9999, 12, 31, 23, 59, 59),
        "{FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF}", "ğüşıöç 漢字 \uD83D\uDE00", "ğ".repeat(3000), BYTES, new byte[10000],
        Long.MAX_VALUE, LocalDateTime.of(9999, 12, 31, 23, 59, 59, 999_999_900));
    add(types, newest, "day before", true, 7, -1, -1, 1e-7f, 0.1, new BigDecimal("-0.0001"),
        new BigDecimal("0.0000000001"), new BigDecimal("0"), LocalDateTime.of(1899, 12, 29, 6, 0),
        "{12345678-90AB-CDEF-1234-567890ABCDEF}", "a\nb\t\"c\"", "<div>rich</div>", BYTES, BYTES, 9007199254740993L,
        LocalDateTime.of(1899, 12, 29, 6, 0, 0, 100));
    add(types, newest, "day zero", true, 7, 1, 1, 2f, 1.0, new BigDecimal("0.1000"), new BigDecimal("-0.5"),
        new BigDecimal("7"), LocalDateTime.of(1899, 12, 30, 0, 0), "{12345678-90AB-CDEF-1234-567890ABCDEF}", "x", "y",
        BYTES, BYTES, -1L, LocalDateTime.of(2026, 1, 31, 10, 0));
    add(types, newest, "none", null, null, null, null, null, null, null, null, null, null, null, null, null, null, null,
        null, null);
  }

  static void add(Table table, boolean newest, Object... row) throws Exception {
    table.addRow(newest ? row : Arrays.copyOf(row, row.length - 2));
  }

  /** Rows that are older than some of their table's columns. */
  static void grown(Database db) throws Exception {
    Table grown = DatabaseBuilder.newTable("Grown").addColumn(column("Id", DataType.LONG))
        .addColumn(column("Name", DataType.TEXT)).toTable(db);
    for (int i = 1; i <= 3; i++) grown.addRow(i, "old " + i);
    column("Later", DataType.LONG).addToTable(grown);
    column("LaterFlag", DataType.BOOLEAN).addToTable(grown);
    column("LaterText", DataType.TEXT).addToTable(grown);
    for (int i = 0; i < 6; i++) column("Later" + i, DataType.DOUBLE).addToTable(grown);
    grown = db.getTable("Grown");
    grown.addRow(4, "new 4", 40, true, "text 4", 0.5, 1.5, 2.5, 3.5, 4.5, 5.5);
  }

  /** Deleted rows, and rows that were moved to another page as they grew. */
  static void changed(Database db) throws Exception {
    Table changed = DatabaseBuilder.newTable("Changed").addColumn(column("Id", DataType.LONG))
        .addColumn(column("Text", DataType.TEXT).withLengthInUnits(255)).toTable(db);
    for (int i = 0; i < 300; i++) changed.addRow(i, "row " + i);
    for (Row row : changed) {
      int id = row.getInt("Id");
      if (id % 10 == 3) changed.deleteRow(row);
      if (id % 50 == 7) { row.put("Text", ("moved " + id + " ").repeat(20)); changed.updateRow(row); }
    }
  }

  /** Three binary values of 11 MiB, near the most a row may hold, and one text of 7,500,000 characters. */
  static void longValues(String file) throws Exception {
    try (Database db = DatabaseBuilder.newDatabase(Path.of(file)).withFileFormat(Database.FileFormat.V2019).create()) {
      Table photos = DatabaseBuilder.newTable("Photos")
          .addColumn(column("Id", DataType.LONG)).addColumn(column("Photo", DataType.OLE)).toTable(db);
      for (int i = 1; i <= 3; i++) photos.addRow(i, new byte[11 << 20]);
      Table texts = DatabaseBuilder.newTable("Texts")
          .addColumn(column("Id", DataType.LONG)).addColumn(column("Body", DataType.MEMO)).toTable(db);
      texts.addRow(1, "x".repeat(7_500_000));
    }
  }

  /** A file of its own with 200,000 rows, 1,000 of each part. */
  static void many(String file) throws Exception {
    try (Database db = DatabaseBuilder.newDatabase(Path.of(file)).withFileFormat(Database.FileFormat.V2019).create()) {
      Table many = DatabaseBuilder.newTable("Many").addColumn(column("Part", DataType.INT))
          .addColumn(column("Text", DataType.TEXT)).toTable(db);
      for (int part = 0; part < 200; part++) many.addRows(Collections.nCopies(1000, new Object[] {part, "of part " + part}));
    }
  }
}
