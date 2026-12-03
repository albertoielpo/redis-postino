# redis-postino

Redis pub/sub messaging for Node.js microservices, built on [node-redis](https://github.com/redis/node-redis).

- **Load-balanced unicast:** each message goes to **one** random live subscriber instance (at-most-once).
- **Broadcast:** optionally, deliver to **every** live subscriber instance.
- **Dead letter queue (DLQ):** undeliverable messages are stored in Redis, with a TTL.
- **Error queue:** messages whose handler threw are stored in Redis, with the error.
- **Dequeuer (opt-in):** processes the retryable entries of both queues on a schedule: re-publish / re-run, or your own function.
- **No polling:** pure Redis pub/sub.
- **Self-healing:** the subscriber recreates its connection and re-subscribes after Redis comes back.
- **Redis Cluster (experimental):** opt-in `cluster` option, publishers and subscribers can be connected to any node.

For NestJS, use [`nestjs-redis-postino`](https://www.npmjs.com/package/nestjs-redis-postino), which is built on this package.

## Requirements

- Node.js **>= 24.15**
- Redis **>= 7.2**, standalone. [Redis Cluster](#redis-cluster) support is **experimental**.
- ESM only (`import`). Node.js 24 can also `require()` it from CommonJS.

## Installation

```bash
npm i redis-postino redis
```

`redis` (node-redis `>=6.4.0 <7.0.0`) is a peer dependency: the library uses the copy installed by your project. npm 7+ installs it automatically when missing.

## How it works

Every subscriber process gets a random instance id and subscribes to `<channel>:<instanceId>`.
The publisher lists the live instances with `PUBSUB CHANNELS <channel>:*`, then:

- **unicast** (default): publishes to one random instance. If no client receives it, it tries the next instance. If no instance receives it, the message goes to the DLQ.
- **broadcast**: publishes to every instance. It succeeds if at least one instance received the message. The DLQ is not used.

Messages travel as JSON: `{ "id": "<uuid>", "data": <payload> }`, plus `"retryable": true` for retryable unicast messages. Channel names cannot contain `:`.

## Publish messages

```ts
import { PostinoPublisherFactory } from "redis-postino";

const publisher = PostinoPublisherFactory.getInstance(
    {
        connection: { host: "localhost", port: 6379 },
        deadLetterQueue: { enable: true }, // required, no default
        errorQueue: { enable: true } // required, no default
    },
    console // any logger with error/warn/debug and log or info
);

const { success, error } = await publisher.publish({
    channel: "orders",
    payload: { id: 42 }
});

// safe to process again if it ends up in the DLQ or in the error queue (see `retryable` below)
await publisher.publish(
    { channel: "orders", payload: { id: 43 } },
    { retryable: true }
);

// deliver to every live instance
await publisher.publish(
    { channel: "cache-invalidation", payload: { key: "user:1" } },
    { broadcast: true }
);
```

`publish(dto, { retryable = false, broadcast = false })` **never throws**. It returns `{ success: boolean; error?: string }`.

`retryable` marks the message as safe to process again (**the handler must be idempotent**). It is stored as `retry: true` in the dead letter queue entry, and it travels on the wire so that the error queue entry gets `retry: true` too if the handler throws.
Retryable entries are processed again only by the [dequeuer](#dequeuer), when it is enabled on that queue. Otherwise nothing is retried and the entries expire after the queue TTL.

It is ignored for broadcasts, which never go to the DLQ. The positional form `publish(dto, retry, broadcast)` still works but is deprecated.

## Subscribe to a channel

```ts
import { PostinoSubscriberFactory } from "redis-postino";

const subscriber = PostinoSubscriberFactory.getInstance(
    {
        connection: { host: "localhost" },
        deadLetterQueue: { enable: true },
        errorQueue: { enable: true }
    },
    console
);

await subscriber.subscribe("orders", async (order: { id: number }) => {
    // handle the message
});
```

- Handlers can be `async`; they are awaited.
- Handlers are wrapped in a try/catch. A failure is logged and stored in the error queue, and never stops the subscriber.
- `subscribe()` never throws. It returns `true` when the Redis subscription is active. If Redis is unreachable the handler is still registered and is subscribed once the connection heals.
- The subscriber connects to Redis on the first `subscribe()`: an instance that never subscribes (e.g. a publish-only application) opens no connection.

## Dequeuer

The dequeuer processes the **retryable** entries of the dead letter queue and of the error queue. It is opt-in, per queue:

```ts
import {
    PostinoDequeuerFactory,
    type PostinoOptionsInput
} from "redis-postino";

const options: PostinoOptionsInput = {
    deadLetterQueue: { enable: true, dequeue: { enable: true } }, // exec: 'auto' (default)
    errorQueue: {
        enable: true,
        dequeue: {
            enable: true,
            exec: async (entry, { attempt, maxAttempts }) => {
                // your own processing: return = success, throw = failure
            },
            intervalMs: 30000
        }
    }
};

const dequeuer = PostinoDequeuerFactory.getInstance(options, console);
dequeuer.start();
// or run it from your own scheduler: await dequeuer.drain('deadLetterQueue');
```

`exec`:

| Queue             | `'auto'` (default)                                                                                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `deadLetterQueue` | re-publishes the message on its channel (unicast, retryable). A failure does not write a new DLQ entry: the original entry is re-queued.                                             |
| `errorQueue`      | re-runs the handler registered **on this instance** for the channel (with `PostinoSubscriberFactory`). An instance without a handler for the channel leaves the entry to the others. |

A function receives `(entry, context)`, where `context` is `{ queue, key, messageId, attempt, maxAttempts, logger }`. `messageId` is the id the message was published with, also for an error queue entry, whose `key` has an id of its own (it falls back to the id part of `key` if the message has no id). The dequeuer logs show the same id (`MessageId: <published id> | Entry <key> ...`). Returning (or resolving) means success, throwing (or rejecting) means failure. An `exec` (also `'auto'`) that takes longer than `execTimeoutMs` counts as a failed attempt: it is **not cancelled** and keeps running in the background, so it may still complete after the entry was re-queued.

On every run, the list is walked from the head, up to the number of references it had when the run started (references added meanwhile wait for the next run):

- **retryable entry** (`retry: true`): claimed (`LREM`, so only one instance processes it), read again, and processed. Success: the entry is deleted. Failure: it is re-queued at the tail with `attempts + 1`, `nextAttemptAt = now + intervalMs` and a fresh TTL. No instance retries it before `nextAttemptAt`, so attempts stay `intervalMs` apart whatever the number of instances. After `maxAttempts` failures it is kept with `retry: false` until its TTL, out of the list.
- **non-retryable entry**: its reference is removed from the list; the entry key stays readable until its TTL.
- **expired or unreadable entry**: its reference is removed from the list.

Things to know:

- `start()` schedules one run per enabled queue, `intervalMs` after the previous run **ended** (`setTimeout` chain): runs never overlap. The first run starts after `intervalMs`.
- Every instance can run it. An entry is processed by one instance only. After the claim, the Redis write that re-queues (or deletes) the entry is tried 3 times; if Redis stays unreachable, or the process crashes in between, the entry is out of the list: it is logged and stays readable until its TTL, but it is not retried.
- `nextAttemptAt` compares clocks of different instances: keep them in sync (NTP); a skew only shifts the next attempt by that much.
- Retrying turns at-most-once into at-least-once for retryable messages: flag as `retryable` only what is safe to process twice.
- A run keeps the queue connection open: with `intervalMs` below 5 minutes, it never idles out.
- Do not run your own queue reader (see [Queues](#queues)) on a queue the dequeuer is enabled on: they would race for the same entries.
- `'auto'` uses the publisher (DLQ) and subscriber (error queue) singletons, created by the factory if needed.

| `dequeue` option | Default  | Description                                                                |
| ---------------- | -------- | -------------------------------------------------------------------------- |
| `enable`         | required | the queue itself must be enabled                                           |
| `exec`           | `'auto'` | `'auto'` or `(entry, context) => void \| Promise<void>`                    |
| `intervalMs`     | `60000`  | delay between the end of a run and the start of the next one               |
| `batchSize`      | `100`    | list references read per Redis call                                        |
| `maxAttempts`    | `5`      | attempts before giving up (the entry is kept with `retry: false`)          |
| `execTimeoutMs`  | `30000`  | an `exec` running longer counts as failed (not cancelled); `0` disables it |

## Shutdown

```ts
await dequeuer.onApplicationShutdown(); // waits for the run in progress (at most 10 s)
await publisher.onApplicationShutdown();
await subscriber.onApplicationShutdown();
```

## Options

The factories are process-wide singletons: the options passed to the first `getInstance()` call win.

```ts
interface PostinoOptionsInput {
    connection?: {
        host?: string; // default 'localhost'
        port?: number; // default 6379
        username?: string;
        password?: string;
        db?: number;
        tls?: boolean | tls.ConnectionOptions;
        connectTimeout?: number; // ms, default 5000
        keepAlive?: number; // TCP keep-alive initial delay in ms, default 5000 (0 disables it)
        commandTimeout?: number; // ms a command may wait to be sent (e.g. while reconnecting), default 3000 (0 disables it)
        reconnect?: {
            maxAttempts?: number; // default 10
            delayMs?: number; // linear backoff step, default 1000 (attempt n waits n * delayMs)
        };
    };
    clientOptions?: Partial<RedisClientOptions>; // raw node-redis options, merged last
    cluster?: {
        // enables Redis Cluster mode (experimental, see below); connection.host / port / db are then ignored
        rootNodes: Array<{ host: string; port: number } | string>; // seed nodes, objects or URLs
        useReplicas?: boolean; // default false
        maxCommandRedirections?: number; // default 16
        nodeAddressMap?: NodeAddressMap; // announced address -> reachable address (NAT, Docker, Kubernetes)
        healthCheckIntervalMs?: number; // subscriber watchdog, default 10000 (0 disables it)
        clusterOptions?: Partial<RedisClusterOptions>; // raw node-redis cluster options, merged last
    };
    dispatchAndClose?: boolean; // default false: open a dedicated connection per publish and close it afterwards
    deadLetterQueue: {
        enable: boolean;
        name?: string;
        ttlInSeconds?: number;
        dequeue?: DequeueOptions;
    }; // enable required; default 'postino-dlq', one week
    errorQueue: {
        enable: boolean;
        name?: string;
        ttlInSeconds?: number;
        dequeue?: DequeueOptions;
    }; // enable required; default 'postino-eq', one week
}

interface DequeueOptions {
    // see Dequeuer
    enable: boolean;
    exec?: "auto" | ((entry, context) => void | Promise<void>); // default 'auto'
    intervalMs?: number; // default 60000, at most 2147483647
    batchSize?: number; // default 100
    maxAttempts?: number; // default 5
    execTimeoutMs?: number; // default 30000, 0 disables it
}
```

`deadLetterQueue.enable` and `errorQueue.enable` have no default: `getInstance()` throws if either is missing.

`getInstance()` also throws on invalid `dequeue` options: `enable` missing, `enable: true` on a disabled queue, `exec` neither `'auto'` nor a function, or a number out of range (`intervalMs` 1 to 2147483647, `execTimeoutMs` 0 to 2147483647, `batchSize` and `maxAttempts` at least 1, all integers).

`commandTimeout` only applies to commands that have not been sent yet. A command already sent to Redis is not cancelled, because cancelling a `PUBLISH` that Redis already ran could deliver the message twice.

When the reconnect attempts run out, the subscriber recreates its connection after 5 s, doubling the delay after each failure up to 60 s. It then re-subscribes every registered channel.

## Redis Cluster

> **Experimental.** Cluster mode is covered by unit tests with mocked clients only; it has not been validated against a real Redis Cluster yet (failover, NAT address mapping, replicas). The `cluster` options and behavior may change in a minor release. Test it in your environment before relying on it in production.

Set `cluster` to connect to a Redis Cluster. Every connection (publisher, subscriber, queues) then uses a node-redis cluster client (`createCluster`).

```ts
const publisher = PostinoPublisherFactory.getInstance(
    {
        connection: { password: "secret", tls: true }, // applied to every node
        cluster: {
            rootNodes: [
                { host: "redis-0", port: 6379 },
                { host: "redis-1", port: 6379 },
                "rediss://redis-2:6379"
            ]
        },
        deadLetterQueue: { enable: true },
        errorQueue: { enable: true }
    },
    console
);
```

- `connection` (credentials, TLS, timeouts, reconnect) and `clientOptions` become the node-redis `defaults`, applied to the root nodes and to every discovered node. `connection.host`, `connection.port` and `connection.db` are ignored: nodes come from the cluster topology, and Redis Cluster only has database 0.
- Postino uses classic pub/sub, which Redis Cluster propagates to every node, so publishers and subscribers can be connected to any node.
- Discovery: `PUBSUB CHANNELS` only lists the subscriptions of the node it runs on, so the publisher queries every node of the topology (the masters, plus the replicas when `useReplicas` is enabled) and publishes each message through the node where its subscriber is connected. `PUBLISH` only counts the receivers on its own node, so this keeps its reply a reliable delivery acknowledgement (at-most-once delivery is preserved). If some nodes cannot be queried (e.g. a master that just died), the publisher refreshes the cluster topology and queries the nodes again, so the subscribers that moved to a newly promoted master are found. Nodes still unreachable are skipped with a warning.
- The subscriber's pub/sub connection is managed by node-redis, which moves it when its node leaves the topology. node-redis does not report a pub/sub connection that ran out of reconnect attempts, so a watchdog checks it every `healthCheckIntervalMs` and recreates the cluster connection when it is dead (or refreshes the topology and re-subscribes when the pub/sub connection is missing).
- Queue entries are stored under `{<queue>}:<id>` (hash-tagged) so that the entry and the list `<queue>` live in the same slot. If the queue name already contains a hash tag (e.g. `{app}dlq`), the standalone format `<queue>:<id>` is kept.

### Things to know

- **Queue key format.** In cluster mode, queue entries are stored as `{<queue>}:<id>` instead of `<queue>:<id>`. Code that reads entries by building the key itself must handle this format. Reading keys from the list (`LPOP <queue>` then `GET <key>`, as in the [reader example](#queues)) works unchanged, because the list holds the full entry keys.
- **`dispatchAndClose` is expensive on a cluster.** Every publish opens a new cluster client, which rediscovers the whole topology and connects to the nodes before publishing. Keep `dispatchAndClose: false` (the default) in cluster mode unless publishes are rare.
- **Every publish queries every node.** Subscriber discovery runs `PUBSUB CHANNELS` on each node of the topology, so the cost of a publish grows with the number of nodes.
- **Use the same `useReplicas` value everywhere.** node-redis only tracks replicas when `useReplicas` is enabled, and the subscriber's pub/sub connection is placed on a random node of its topology. A subscriber with `useReplicas: true` may listen on a replica, which a publisher with `useReplicas: false` never queries: its messages would go to the dead letter queue.
- **The dequeuer needs `useReplicas: false`** (the default). With replicas, its reads can hit a lagging replica that does not have a just-written queue entry yet: the entry looks expired, its reference is removed and it is never retried.
- **Failover.** While a master is down and until a replica is promoted (`cluster-node-timeout`, 15 s by default), the subscribers connected to it miss messages: unicast messages are delivered to the other instances, or go to the dead letter queue if none is left. After the failover the subscribers are healed by node-redis or by the watchdog, within `healthCheckIntervalMs` plus the self-healing delay (5 s).
- **Topology refresh relies on a node-redis internal.** node-redis only refreshes the topology a few seconds after a node starts reconnecting, so a short `connection.reconnect` budget can leave a stale topology (a dead master, no promoted replica). Postino forces a refresh through node-redis' internal `_slots.rediscover()`. If a future node-redis version removes it, a warning is logged and the refresh is skipped.
- **All nodes must be reachable from the application.** The publisher connects to every node of the topology, using the addresses the cluster announces. Behind NAT, Docker or Kubernetes, map them with `cluster.nodeAddressMap`.

## Queues

Each queue is a Redis list of keys. An entry is stored under the key `<queue>:<id>` (`{<queue>}:<id>` in cluster mode) with the configured TTL, and its key is pushed to the list `<queue>`.
Redis deletes an expired entry key automatically, but **does not remove its key from the list**: skip keys whose value is gone.

Dead letter queue entry (the type is exported as `PostinoDeadLetterEntry`):

```ts
interface PostinoDeadLetterEntry<T> {
    channel: string; // the channel
    message: T; // the payload
    retry: boolean; // the `retryable` option of publish(); false once the dequeuer gives up
    attempts?: number; // dequeuer attempts, absent before the first one
    nextAttemptAt?: number; // epoch ms: not retried before (set when re-queued)
}
```

Error queue entry (exported as `PostinoErrorQueueEntry`):

```ts
interface PostinoErrorQueueEntry {
    subscribeChannel: string; // the instance channel, `<channel>:<instanceId>`
    channel?: string | null; // the channel (null if it could not be extracted); absent on entries written by older versions
    message: string | null; // the raw message received ({"id":...,"data":...})
    error: { name?: string; message: string; stack?: string };
    retry?: boolean; // the `retryable` option of publish() (carried on the wire); false once the dequeuer gives up; absent on older entries
    attempts?: number; // dequeuer attempts, absent before the first one
    nextAttemptAt?: number; // epoch ms: not retried before (set when re-queued)
}
```

Reading a queue with node-redis:

```ts
import { createClient } from "redis";

const redis = await createClient().connect();
for (
    let key = await redis.lPop("postino-dlq");
    key;
    key = await redis.lPop("postino-dlq")
) {
    const data = await redis.get(key);
    if (!data) continue; // entry expired
    const { channel, message, retry } = JSON.parse(data);
    // ...your own processing (or enable the dequeuer instead: see Dequeuer)
}
await redis.close();
```

## Changelog

See `CHANGELOG.md`, included in the package.

## License

MIT
