# Apache Artemis

The engine `artemis` of `@libredb/provider-activemq` looks at the queues of Apache Artemis.
[activemq.md](activemq.md) holds what both engines of the package share: the connection fields, the commands, the columns, the limits and the security notes.
This document adds what is Artemis's own, measured with 2.44.0 and 2.58.0.

## Origin

A broker holds its list of origins in `etc/jolokia-access.xml`, which is written when the broker is created, from the `--http-host` it is given.
One created with `--http-host 0.0.0.0` takes `http://0.0.0.0`, and one created without takes `localhost` with any port.
The image `apache/artemis` as it comes takes the address the package sends where the field is empty.

## A user that only reads

A role may be given the operations that read and no other.
Three files of the broker hold it:

```
# etc/artemis-users.properties, and etc/artemis-roles.properties
viewer = <password>
view = viewer
```

```
# etc/artemis.profile: the roles the web console takes, with commas between them
HAWTIO_ROLES='amq,view'
```

```xml
<!-- etc/management.xml, in <match domain="org.apache.activemq.artemis"> -->
<access method="list*" roles="view,amq"/>
<access method="get*" roles="view,amq"/>
<access method="is*" roles="view,amq"/>
<access method="browse*" roles="view,amq"/>
<access method="count*" roles="view,amq"/>
```

The package needs no other operation than these.
Restart the broker after the change: until then it refuses the new user as one with a wrong password.
A user whose role is not in `HAWTIO_ROLES` is refused by the web console as one with a wrong password is, and the failure names both.

## What a browse does

A message whose time is over stays, and is shown with its `expires`, until the broker's own check takes it.
A filter is held against the whole queue.
The headers in a filter are `AMQPriority`, `AMQTimestamp`, `AMQUserID` and the others Artemis names so; a property of the application is written by its name.

## What is not shown

The result says each of these where it is so, with the number of messages.

- Artemis shows at most 256 characters of a text, and the first 256 bytes of a byte message, a map, an object or a stream.
  It does not tell whether those bytes are all, so the result counts the bodies that are 256 bytes long or more.
  The address setting `management-message-attribute-size-limit` changes the limit.
- Artemis does not show the body of a large message.
- Artemis does not show messages that are out for delivery to a consumer or scheduled for later.
- A message with a numeric property that is infinite or no number is shown by its position alone.
  Each message is asked for by itself then, and at most 200 are shown.

## A backup broker

A backup that waits answers the bridge and has no queue until it takes over.
Test Connection says so, and the connection shows the queues once the broker is active.
Measured with a pair of 2.58.0 on one shared store.

## Wrong passwords

Artemis takes no sign-in from an address for some seconds after several wrong passwords.
The failure says for how many seconds.
What the package does about a refused password is in [activemq.md](activemq.md).
