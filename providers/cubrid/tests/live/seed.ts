/** What the live checks and the captured answers look at: the objects of one owner, one or more of each kind. */
import type { Release } from "./server";

export const OWNER = "SHOP";

/** A routine in the server's own language, which 11.4 has and 11.2 has not. */
const STORED = [
  "CREATE FUNCTION f_add(a INT, b INT) RETURN INT AS BEGIN IF a > 0 THEN RETURN a + b; ELSE RETURN 0; END IF; END;",
  "CREATE PROCEDURE p_do(a INT, b OUT INT) AS x INT; BEGIN FOR i IN 1..3 LOOP x := i; END LOOP; b := a; END;",
];

/** What the owner makes itself, since 11.2 takes no owner in front of the name of a routine. */
export const routinesOf = (release: Release): string[] => [
  "CREATE FUNCTION f_java(a INT, b VARCHAR) RETURN VARCHAR AS LANGUAGE JAVA NAME 'Shop.f(int, java.lang.String) return java.lang.String' COMMENT 'j'",
  "CREATE PROCEDURE p_java(a INT, b OUT INT) AS LANGUAGE JAVA NAME 'Shop.p(int, int[])'",
  ...(release === "11.4" ? STORED : []),
];

/** What a member of DBA makes. */
export function seedOf(passwords: { readonly shop: string; readonly clerk: string }): string[] {
  return [
    `CREATE USER shop PASSWORD '${passwords.shop}'`,
    `CREATE USER clerk PASSWORD '${passwords.clerk}'`,
    "CREATE TABLE shop.customer (id INT AUTO_INCREMENT PRIMARY KEY, name VARCHAR(50) NOT NULL COMMENT 'full name', mail VARCHAR(80) UNIQUE, born DATE DEFAULT DATE'2000-01-01', tag SET(VARCHAR(10)), k ENUM('a','b') DEFAULT 'a', note STRING DEFAULT 'it''s') COMMENT='people'",
    "CREATE TABLE shop.orders (id BIGINT, line INT, cust INT, amount NUMERIC(12,2) DEFAULT 0, rate NUMERIC(20,12), PRIMARY KEY (id, line), CONSTRAINT fk_cust FOREIGN KEY (cust) REFERENCES shop.customer(id) ON DELETE CASCADE)",
    "CREATE INDEX i_amount ON shop.orders (amount DESC, cust)",
    "CREATE INDEX i_low ON shop.customer (LOWER(name))",
    "CREATE INDEX i_part ON shop.orders (cust) WHERE cust > 10",
    "CREATE VIEW shop.v_big AS SELECT id, amount FROM shop.orders WHERE amount > 100 COMMENT='large ones'",
    "CREATE SERIAL shop.s_no START WITH 10 INCREMENT BY 5 MAXVALUE 1000",
    "CREATE TABLE shop.part (d INT, v INT) PARTITION BY RANGE (d) (PARTITION p0 VALUES LESS THAN (10), PARTITION p1 VALUES LESS THAN MAXVALUE)",
    'CREATE TABLE shop."Odd na/me x" ("sel ect" INT, "ğ" INT)',
    "CREATE TRIGGER shop.t_ins AFTER INSERT ON shop.customer EXECUTE INSERT INTO shop.part VALUES (obj.id, 1)",
    "CREATE SYNONYM shop.syn FOR shop.customer",
    "GRANT SELECT ON shop.customer TO clerk",
    "INSERT INTO shop.customer (name, mail) VALUES ('Ada', 'a@example.org'), ('Grace', 'g@example.org')",
    "INSERT INTO shop.orders (id, line, cust, amount) VALUES (1, 1, 1, 12.5), (1, 2, 1, 200), (2, 1, 2, 300)",
  ];
}
