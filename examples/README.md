# Examples

Runnable examples of [`redis-postino`](../packages/core/README.md) (`examples/core`) and [`nestjs-redis-postino`](../packages/nestjs/README.md) (`examples/nestjs`), against a real Redis.

They are private npm workspaces of this repository: they use the **local build** of the packages, not the published ones.

## Setup

Requirements: Node.js >= 24.15 and Docker.

```bash
npm i                                              # at the root: installs and links the workspaces
npm run build                                      # builds the packages (and the NestJS example): run it again after changing a package
docker compose -f examples/docker-compose.yml up -d   # Redis 7.4 on localhost:6379
```

Another Redis works too: set `REDIS_HOST` and `REDIS_PORT` (the Compose file also reads `REDIS_PORT`, to publish Redis on another port).

The core examples are TypeScript files run directly by Node (type stripping): no build step. Set `VERBOSE=1` to see the library's informational and debug logs. The `[postino] ERROR` / `WARN` lines in the outputs below are logged by the library on purpose (undelivered message, failed handler, failed attempt).

Every example uses its own channel and its own queues (`examples-<nn>-dlq`, `examples-<nn>-eq`, one-hour TTL), and the queue examples empty them at start.

## Core (`redis-postino`)

Run them from the root with `npm run <nn> -w examples/core`, or from `examples/core` with `npm run <nn>`.

| #   | File                                                                | Shows                                                                                          |
| --- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| 01  | [`01-publish-subscribe.ts`](core/src/01-publish-subscribe.ts)       | `subscribe()`, unicast `publish()` and its `{ success }` result, shutdown                      |
| 02  | [`02-load-balancing.ts`](core/src/02-load-balancing.ts)             | 3 subscriber processes: each message goes to one random instance                               |
| 03  | [`03-broadcast.ts`](core/src/03-broadcast.ts)                       | `{ broadcast: true }`: every instance gets every message                                       |
| 04  | [`04-dead-letter-queue.ts`](core/src/04-dead-letter-queue.ts)       | undelivered messages in the dead letter queue, `retryable` → `retry: true`                     |
| 05  | [`05-error-queue.ts`](core/src/05-error-queue.ts)                   | a throwing handler: error queue entry, the subscriber keeps working                            |
| 06  | [`06-dequeuer-auto.ts`](core/src/06-dequeuer-auto.ts)               | dequeuer `'auto'` on the DLQ: a retryable message is re-published once a subscriber shows up   |
| 07  | [`07-dequeuer-custom-exec.ts`](core/src/07-dequeuer-custom-exec.ts) | dequeuer with a custom `exec` on the error queue, run on demand with `drain()`; `attempts`     |
| 08  | [`08-graceful-shutdown.ts`](core/src/08-graceful-shutdown.ts)       | a long-running service (chained `setTimeout`) with dequeuer, stopped cleanly on Ctrl+C/SIGTERM |

[`shared.ts`](core/src/shared.ts) holds the connection, the logger and small Redis helpers used to show the queues; [`instances/`](core/src/instances) the subscriber process and the launcher of examples 02 and 03.

### 01 — Publish and subscribe

```
▶ Subscribe to "ex01-greetings"
  subscribed: true

▶ Publish 3 messages
  publish #1 -> { success: true }
  handler received #1: hello from postino
  ...
```

Note: the subscriber is typed `PostinoSubscriber<object>`, so a handler declared as `(order: Order) => ...` does not compile under `strict`. The examples take `message` and narrow it (`const order = message as Order`).

### 02 — Load balancing

```
▶ Publish 9 orders
  [instance 1] handled {"orderId":1}
  [instance 3] handled {"orderId":2}
  ...
▶ Messages handled per instance
  instance 1: 5
  instance 2: 0
  instance 3: 4
```

The split is random and changes on every run: the sum is always 9, and no message is handled twice.

To start the instances yourself, run this in two or three terminals:

```bash
npm run instance -w examples/core -- 02 ex02-orders
```

then publish from another one with `npm run 02 -w examples/core -- --publish-only`. Stop the instances with Ctrl+C. With no instance running, every order goes to the dead letter queue.

### 03 — Broadcast

```
▶ Messages handled per instance (every instance got both)
  instance 1: 2
  instance 2: 2
  instance 3: 2

▶ Broadcast with no live instance
  [postino] ERROR ... Message broadcasting on ex03-cache-invalidation failed on every subscriber.
  -> { success: false, error: '... delivery failed on every subscriber' }
```

### 04 — Dead letter queue

```
▶ Entries of the dead letter queue "examples-04-dlq"
  examples-04-dlq:<id> { channel: 'ex04-invoices', message: { invoiceId: 1 }, retry: false }
  examples-04-dlq:<id> { channel: 'ex04-invoices', message: { invoiceId: 2 }, retry: true }
```

The entries stay in Redis (one-hour TTL): `docker compose -f examples/docker-compose.yml exec redis redis-cli LRANGE examples-04-dlq 0 -1`, then `... redis-cli GET <key>`.

### 05 — Error queue

```
▶ Entries of the error queue "examples-05-eq"
  examples-05-eq:<id> { channel: 'ex05-payments', message: '{"id":"...","data":{"paymentId":2,"amount":-5}}', retry: false, error: 'invalid amount -5' }
  examples-05-eq:<id> { channel: 'ex05-payments', message: '{"id":"...","data":{"paymentId":3,"amount":-7},"retryable":true}', retry: true, error: 'invalid amount -7' }

▶ The subscriber still works
  handler processed payment 4
```

### 06 — Dequeuer `'auto'` (about 5 s)

```
▶ Publish a retryable order with no subscriber
  [0.0s] -> { success: false, ... }
▶ Start the dequeuer (a run every 2 s)
  [postino] WARN ... failed (attempt 1/5): ... No active subscribers for channel: ex06-orders. Re-queued
▶ Subscribe after 3.0s
  [4.1s] handler received order 7, re-published by the dequeuer
```

### 07 — Dequeuer with a custom `exec`

```
▶ drain('errorQueue') #1
  exec attempt 1/5 for { to: 'someone@example.com' } (original error: SMTP timeout)
  result: { succeeded: 0, requeued: 1, exhausted: 0, removed: 0, skipped: 0 }
  entry re-queued: attempts=1, nextAttemptAt=+468ms
...
▶ drain('errorQueue') #3
  exec attempt 3/5 for { to: 'someone@example.com' } (original error: SMTP timeout)
  exec succeeded
  result: { succeeded: 1, requeued: 0, exhausted: 0, removed: 0, skipped: 0 }
```

### 08 — Graceful shutdown

Runs until Ctrl+C:

```
▶ Running: press Ctrl+C to stop
  handled order 1
  handled order 2
^C
▶ SIGINT received: shutting down
  done: the process exits once nothing is left in the event loop
```

## NestJS (`nestjs-redis-postino`)

A worker service with no HTTP server ([`src/`](nestjs/src)):

- [`app.module.ts`](nestjs/src/app.module.ts): `PostinoModule.forRoot()` with the dequeuer enabled on both queues (`'auto'`, every 5 s).
- [`orders.service.ts`](nestjs/src/orders/orders.service.ts): an injected `PostinoChannel<OrderCreated>` (`@InjectPostinoChannel`); publishes an order every second, every 5th one `retryable`.
- [`orders.subscriber.ts`](nestjs/src/orders/orders.subscriber.ts): `@PostinoSubscriberHost()` / `@PostinoSubscribe()`; every 5th order fails during its first 3 seconds (a "payment gateway" outage), lands in the error queue, and the dequeuer re-runs the handler about 5 s later.

NestJS needs decorator metadata, so this example is compiled with `tsc` (`npm run build` at the root builds it too):

```bash
npm run build -w examples/nestjs
npm start -w examples/nestjs
```

```
LOG [OrdersService] published 12345-4: delivered
LOG [OrdersSubscriber] handled 12345-4 (amount 40) on pid 12345, 2 ms after it was created
ERROR [PostinoSubscriber] An error occurred on channel ex-nest-orders:<instance> ... payment gateway timeout for 12345-5
LOG [OrdersService] published 12345-5 (retryable): delivered
...
LOG [OrdersSubscriber] handled 12345-5 (amount 50) on pid 12345, 4987 ms after it was created
LOG [PostinoDequeuer] Dequeuer run on examples-nest-eq completed: {"succeeded":1,"requeued":0,"exhausted":0,"removed":0,"skipped":0}
```

Start it in **two terminals** to see the orders of both instances spread over the two processes (`handled <pid>-<n> ... on pid <other pid>`), and the failed orders retried by either instance (`skipped` counts the entries another instance claimed first). `VERBOSE=1` adds the library's debug logs. Ctrl+C runs the Nest shutdown hooks (publish timer, dequeuer, Redis connections); the process then exits with code 130, as for any process stopped by SIGINT.

## Clean up

```bash
docker compose -f examples/docker-compose.yml down
```
