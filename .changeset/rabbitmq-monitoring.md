---
"@libredb/provider-rabbitmq": minor
---

The Monitoring page says what the broker is doing.
Its overview shows the messages ready and unacknowledged, the publish, deliver and acknowledge rates, the queues and the alarm state, and to a user with the monitoring or the administrator tag also the connections, the nodes that run and the ones nearest to their memory and disk limits.
Sessions lists the client connections, and Tables the 100 queues and streams with the most messages ready that the user can list.
A figure the broker did not send is left out, and a broker with its statistics off says so.
A host whose SDK is 0.7.0 or older refuses the whole overview, whose `metrics` it does not know, so a host takes this release with SDK 0.8.0 beside it.
