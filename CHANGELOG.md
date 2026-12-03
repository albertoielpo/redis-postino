# Changelog

All notable changes to `redis-postino` and `nestjs-redis-postino`. Both packages are released together with the same version.

## 1.2.0

### Changed

- `redis` is a peer dependency (`>=6.4.0 <7.0.0`) of `redis-postino` instead of a dependency (`nestjs-redis-postino` gets it through `redis-postino`): the library uses the node-redis copy of the project, so an application on another 6.x minor no longer installs a second copy, and a version outside the range fails at install time.
- The `retryable` publish option is sent on the wire (`{ id, data, retryable: true }`, only when true and not broadcast); non-retryable messages keep the `{ id, data }` format.
- Error queue entries also carry `channel` (the logical channel) and `retry` (the `retryable` flag of the message). Dead letter and error queue entries get `attempts` once the dequeuer re-queues them.
- The subscriber connects to Redis on the first `subscribe()` instead of at construction (the cluster watchdog starts with it): an application without handlers (e.g. publish-only, or `PostinoModule` without `@PostinoSubscribe`) no longer keeps an idle subscriber connection. `subscribe()` after `onApplicationShutdown()` returns `false` without connecting.

### Added

- **Dequeuer** (opt-in, `deadLetterQueue.dequeue` / `errorQueue.dequeue`): processes the retryable entries of the queues on a schedule (`setTimeout` chain, runs never overlap) or on demand (`drain()`).
  - `exec: 'auto'`: the DLQ entry is re-published on its channel; the error queue entry is re-run by the local handler of the channel. Or a custom `(entry, context) => void | Promise<void>`.
  - an entry is claimed with `LREM` and read again, so only one instance processes it, with up-to-date data; failures are re-queued with `attempts + 1` and `nextAttemptAt` (no instance retries before `intervalMs`) up to `maxAttempts`, then kept with `retry: false` (`SET ... KEEPTTL XX`).
  - the Redis writes after a claim are tried 3 times; a run visits at most the references present when it started; `exec` is bounded by `execTimeoutMs` (default 30 s, `0` disables it); `intervalMs` is capped at 2147483647 (`setTimeout` limit).
  - after `onApplicationShutdown()` the queue still works (process-wide singleton) but closes its connection right after each operation, so a late write never keeps the process alive.
  - cluster: the dequeuer needs `useReplicas: false` (documented).
  - references of non-retryable, expired or unreadable entries are removed from the list.
  - core: `PostinoDequeuerFactory`; NestJS: `PostinoDequeuerService`, started on bootstrap and exported by `PostinoModule`.
- Exported types for the queue entries: `PostinoDeadLetterEntry`, `PostinoErrorQueueEntry`.
- `CHANGELOG.md` is included in both npm packages.

### Fixed

- `subscribe()` (core `PostinoSubscriber`, Nest `PostinoSubscriberService`) accepts a handler typed with its own payload, e.g. `subscribe('orders', (order: Order) => ...)` or `subscribe<Order>('orders', handler)`: the subscriber was typed `PostinoSubscriber<object>`, so under `strict` only `(message: object) => ...` compiled. Types only, no runtime change.

## 1.1.1

### Changed

- `publish()` (core `PostinoPublisher`, Nest `PostinoPublisherService` and `PostinoChannel`) takes an options object: `publish(message, { retryable, broadcast })`. `retry` is renamed `retryable`: it only flags the DLQ entry for a retry job, which is not shipped yet and must be implemented separately. The positional `(retry, broadcast)` booleans are deprecated but still accepted. The DLQ entry keeps its `retry` field.
- The `retryable` publish option is sent on the wire (`{ id, data, retryable: true }`, only when true and not broadcast); non-retryable messages keep the `{ id, data }` format.
- Error queue entries also carry `channel` (the logical channel) and `retry` (the `retryable` flag of the message). Dead letter and error queue entries get `attempts` once the dequeuer re-queues them.
- The subscriber connects to Redis on the first `subscribe()` instead of at construction (the cluster watchdog starts with it): an application without handlers (e.g. publish-only, or `PostinoModule` without `@PostinoSubscribe`) no longer keeps an idle subscriber connection. `subscribe()` after `onApplicationShutdown()` returns `false` without connecting.
- `publish()` (core `PostinoPublisher`, Nest `PostinoPublisherService` and `PostinoChannel`) takes an options object: `publish(message, { retryable, broadcast })`. `retry` is renamed `retryable`. The positional `(retry, broadcast)` booleans are deprecated but still accepted. The DLQ entry keeps its `retry` field.

## 1.1.0

### Changed

- **Breaking:** `deadLetterQueue.enable` and `errorQueue.enable` are required, with no default. `getInstance()` and the Nest module throw if either is missing. Set `enable: true` on both to keep the previous behavior.

### Added

- **Dequeuer** (opt-in, `deadLetterQueue.dequeue` / `errorQueue.dequeue`): processes the retryable entries of the queues on a schedule (`setTimeout` chain, runs never overlap) or on demand (`drain()`).
  - `exec: 'auto'`: the DLQ entry is re-published on its channel; the error queue entry is re-run by the local handler of the channel. Or a custom `(entry, context) => void | Promise<void>`.
  - an entry is claimed with `LREM` and read again, so only one instance processes it, with up-to-date data; failures are re-queued with `attempts + 1` and `nextAttemptAt` (no instance retries before `intervalMs`) up to `maxAttempts`, then kept with `retry: false` (`SET ... KEEPTTL XX`).
  - the Redis writes after a claim are tried 3 times; a run visits at most the references present when it started; `exec` is bounded by `execTimeoutMs` (default 30 s, `0` disables it); `intervalMs` is capped at 2147483647 (`setTimeout` limit).
  - after `onApplicationShutdown()` the queue still works (process-wide singleton) but closes its connection right after each operation, so a late write never keeps the process alive.
  - cluster: the dequeuer needs `useReplicas: false` (documented).
  - references of non-retryable, expired or unreadable entries are removed from the list.
  - core: `PostinoDequeuerFactory`; NestJS: `PostinoDequeuerService`, started on bootstrap and exported by `PostinoModule`.
- Exported types for the queue entries: `PostinoDeadLetterEntry`, `PostinoErrorQueueEntry`.
- **Experimental** Redis Cluster support (`cluster` option) in `redis-postino` and `nestjs-redis-postino`:
  - connections use a node-redis cluster client; `connection` / `clientOptions` are applied to every node.
  - the publisher discovers subscribers on every node of the topology and publishes through the node each subscriber is connected to (`PUBLISH` replies only count local receivers in a cluster).
  - the cluster topology is refreshed when some nodes cannot be queried, so subscribers on a newly promoted master are found after a failover.
  - queue entries are hash-tagged (`{<queue>}:<id>`) so the `MULTI` writing entry and list does not fail with `CROSSSLOT`.
  - subscriber watchdog (`cluster.healthCheckIntervalMs`) that heals a dead pub/sub connection, since node-redis does not emit `terminated` for clusters.

## 1.0.0

First release. Port of the previous internal ioredis-based library to node-redis, under the new names `redis-postino` and `nestjs-redis-postino`.

### Design notes: fixes carried over from the previous library

Each of these has a `regression(...)` unit test so it cannot silently come back.

- **Queue idle timer** has an explicit delay (5 min). It used to fire immediately and close the connection after every write. `regression(H1)`
- **DLQ entry** is `{ channel, message, retry }`; **error queue entry** includes `subscribeChannel`. `regression(H2)`
- **Broadcast** lists the instance channels with `PUBSUB CHANNELS` and publishes to each of them, because `PUBLISH` does not support patterns. `regression(H3)`
- **`MessageId:`** prefix in the delivery logs; the idle timer is cleared on shutdown. `regression(H4)`
- **Connection self-healing** `regression(H5)`:
  - the publisher reuses its connection and reconnects only when it is no longer usable;
  - `safeQuit`: graceful `close()` with a 2 s timeout, then a forced `destroy()`;
  - queue entries are namespaced as `<queue>:<id>`, and the idle close drops the connection;
  - the subscriber recreates its connection when it is permanently closed and re-subscribes every channel;
  - tuned defaults (keep-alive 5 s, connect timeout 5 s, command timeout 3 s, bounded reconnects);
  - every shutdown is async, awaited and never throws.
- NestJS is a peer dependency expressed as a range; the core has no NestJS dependency.

### Fixed during the port

- Subscriber logs no longer print `undefined` (nested `logger.log` call).
- Shutdown unsubscribes the real instance channels, and awaits the unsubscribe.
- No self-healing reconnection after an intentional shutdown.
- No duplicated handler execution after a reconnection (node-redis re-subscribes by itself; the listener is registered once).
- Error queue entries keep the raw message and the real error (`name`, `message`, `stack`).
- A handler registered while Redis is down is kept and subscribed once the connection heals.
- NestJS bootstrap waits for the subscriptions.
- `forRootAsync` applies `imports` and `providers`.

### Known behavior (unchanged)

- Broadcast with no live subscriber returns `success: false` and does not use the DLQ.
- Factories are process-wide singletons: the options of the first `getInstance()` call win.
- Publisher and subscriber share the queue connection; both close it on shutdown (idempotent).
- The queue list TTL is refreshed on every write, while each entry expires on its own: the list can reference expired keys.
- One handler per channel per process.
