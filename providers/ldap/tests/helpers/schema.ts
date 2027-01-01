/** A small schema for the tests, in the words of RFC 4519 and with the odd shapes servers have. */
import type { DirectoryEntry } from "./ldap-server";

const TEXT = "1.3.6.1.4.1.1466.115.121.1.15";

export const ATTRIBUTE_TYPES: readonly string[] = [
  "( 2.5.4.0 NAME 'objectClass' SYNTAX 1.3.6.1.4.1.1466.115.121.1.38 )",
  `( 2.5.4.41 NAME 'name' EQUALITY caseIgnoreMatch SUBSTR caseIgnoreSubstringsMatch SYNTAX ${TEXT}{32768} )`,
  "( 2.5.4.3 NAME ( 'cn' 'commonName' ) SUP name )",
  "( 2.5.4.4 NAME ( 'sn' 'surname' ) SUP name )",
  "( 2.5.4.35 NAME 'userPassword' SYNTAX 1.3.6.1.4.1.1466.115.121.1.40{128} )",
  "( 2.5.4.31 NAME 'member' SYNTAX 1.3.6.1.4.1.1466.115.121.1.12 )",
  "( 1.3.6.1.1.1.1.0 NAME 'uidNumber' SYNTAX 1.3.6.1.4.1.1466.115.121.1.27 SINGLE-VALUE )",
  "( 0.9.2342.19200300.100.1.60 NAME 'jpegPhoto' SYNTAX 1.3.6.1.4.1.1466.115.121.1.28 )",
  `( 2.5.4.13 NAME 'description' SUBSTR caseIgnoreSubstringsMatch SYNTAX ${TEXT} )`,
];

export const OBJECT_CLASSES: readonly string[] = [
  "( 2.5.6.0 NAME 'top' ABSTRACT MUST objectClass )",
  "( 2.5.6.6 NAME 'person' SUP top STRUCTURAL MUST ( sn $ cn ) MAY ( userPassword $ description ) )",
  "( 1.2.3.1 NAME 'photographed' SUP person STRUCTURAL MUST description MAY ( jpegPhoto $ uidNumber $ CN ) )",
  "( 1.2.3.2 NAME 'roundOne' SUP roundTwo AUXILIARY MAY member )",
  "( 1.2.3.3 NAME 'roundTwo' SUP roundOne AUXILIARY MAY sn )",
  "( 1.2.3.4 NAME 'orphan' SUP nobody AUXILIARY MAY member )",
];

export const SUBSCHEMA: DirectoryEntry = {
  dn: "cn=Subschema",
  attributes: { objectClass: ["top", "subschema"], objectClasses: OBJECT_CLASSES, attributeTypes: ATTRIBUTE_TYPES },
};
