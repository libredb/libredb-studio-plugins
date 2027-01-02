# @libredb/provider-activemq

## 0.1.4

### Patch Changes

- Updated dependencies [4b8df75]
  - @libredb/provider-sdk@0.23.0

## 0.1.3

### Patch Changes

- Updated dependencies [24fe744]
  - @libredb/provider-sdk@0.22.2

## 0.1.2

### Patch Changes

- Updated dependencies [ddc5f0a]
  - @libredb/provider-sdk@0.22.1

## 0.1.1

### Patch Changes

- 8ce52b9: The browser corrects and capitalises nothing in the box of Origin, which the broker compares letter by letter.

## 0.1.0

### Minor Changes

- a98f836: Looks at the queues of Apache Artemis and Apache ActiveMQ Classic without taking a message, measured with Artemis 2.44.0 and 2.58.0 and Classic 5.19.13 and 6.4.1: messages with their headers, properties and body, a filter over them, and lists of queues, addresses, topics, subscriptions, consumers and connections.
  The package itself sends, moves and removes nothing; Classic puts messages whose time is over away when a queue is looked at, as it does for a consumer.
