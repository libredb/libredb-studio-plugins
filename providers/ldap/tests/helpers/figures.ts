/** The figures two servers keep of themselves, each in the shape it was seen in. */
import type { DirectoryEntry, Script } from "./ldap-server";
import { ROOT } from "./ldap-server";

const MONITOR = "cn=Monitor";
const figure = (names: string, attributes: DirectoryEntry["attributes"]): DirectoryEntry => ({
  dn: `${names},${MONITOR}`,
  attributes,
});

/** Each figure is an entry of its own, and two of them are called cn=Current. */
export const OPENLDAP: Script = {
  root: { ...ROOT, monitorContext: [MONITOR] },
  entries: [
    { dn: MONITOR, attributes: { monitoredInfo: ["OpenLDAP: slapd 2.6.15 (Jan  1 2027 00:00:00)"] } },
    figure("cn=Connections", {}),
    figure("cn=Time", {}),
    figure("cn=Statistics", {}),
    figure("cn=Current,cn=Time", { monitorTimestamp: ["20270101000000Z"], monitorCounter: ["99"] }),
    figure("cn=Uptime,cn=Time", { monitoredInfo: ["93784"] }),
    figure("cn=Current,cn=Connections", { monitorCounter: ["7"] }),
    figure("cn=Total,cn=Connections", { monitorCounter: ["1234"] }),
    figure("cn=Entries,cn=Statistics", { monitorCounter: ["56789"] }),
    figure("cn=Operations", { monitorOpCompleted: ["4321"] }),
  ],
};

/** The figures are attributes of one entry, which the server's own entry does not name. */
export const DS389: Script = {
  root: { ...ROOT, vendorName: ["389 Project"], vendorVersion: ["389-Directory/3.1.2 B2025.1"] },
  entries: [
    {
      dn: "cn=monitor",
      attributes: {
        starttime: ["20270101000000Z"],
        currenttime: ["20270102020304Z"],
        currentconnections: ["7"],
        totalconnections: ["1234"],
        opscompleted: ["4321"],
        entriessent: ["56789"],
      },
    },
  ],
};
