# nestjs-redis-postino

NestJS module for [`redis-postino`](https://www.npmjs.com/package/redis-postino): decorator-based Redis pub/sub for microservices.

- **Load-balanced unicast:** each message goes to **one** random live instance of the subscribing service (at-most-once).
- **Broadcast:** optionally, deliver to **every** live instance.
- **Dead letter queue** and **error queue** stored in Redis, with an opt-in **dequeuer** that retries the retryable entries.
- **Typed channels** through generics, injected with a decorator.
- **Self-healing** subscriber connection.
- **Redis Cluster** support through the `cluster` option (experimental).

## Requirements

- Node.js **>= 24.15**
- NestJS **12**
- Redis **>= 7.2**, standalone. Redis Cluster support is **experimental** (see [Redis Cluster](https://www.npmjs.com/package/redis-postino#redis-cluster)).
- ESM only. Node.js 24 can also `require()` it from CommonJS.

## Installation

```bash
npm i nestjs-redis-postino
```

It installs [`redis-postino`](https://www.npmjs.com/package/redis-postino) and its peer dependency `redis` (node-redis `>=6.4.0 <7.0.0`). If your application already depends on `redis`, its version must be in that range.

## Quick start

### 1. Register the module once (it is global)

```ts
import { Module } from "@nestjs/common";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { PostinoModule } from "nestjs-redis-postino";

@Module({
    imports: [
        ConfigModule.forRoot(),
        PostinoModule.forRootAsync({
            imports: [ConfigModule],
            inject: [ConfigService],
            useFactory: (config: ConfigService) => ({
                connection: {
                    host: config.getOrThrow<string>("REDIS_HOST"),
                    port: 6379
                },
                deadLetterQueue: { enable: true }, // required, no default
                errorQueue: { enable: true } // required, no default
            })
        }),
        OrdersModule
    ]
})
export class AppModule {}
```

`PostinoModule.forRoot(options)` accepts the same options synchronously.

To connect to a **Redis Cluster** (**experimental**: not yet validated against a real cluster, see the [`redis-postino` notes](https://www.npmjs.com/package/redis-postino#redis-cluster)), pass `cluster` (the rest of the module is unchanged):

```ts
useFactory: (config: ConfigService) => ({
    connection: { password: config.get<string>("REDIS_PASSWORD") }, // applied to every node
    cluster: {
        rootNodes: config
            .getOrThrow<string>("REDIS_CLUSTER_NODES") // "redis-0:6379,redis-1:6379,redis-2:6379"
            .split(",")
            .map((node) => `redis://${node}`)
    },
    deadLetterQueue: { enable: true },
    errorQueue: { enable: true }
}),
```

### 2. Publish

Register every channel you publish on, then inject it with `@InjectPostinoChannel()`:

```ts
import { Injectable, Module } from "@nestjs/common";
import {
    InjectPostinoChannel,
    PostinoChannel,
    PostinoModule
} from "nestjs-redis-postino";

interface OrderCreated {
    id: number;
}

@Injectable()
export class OrdersService {
    constructor(
        @InjectPostinoChannel("orders")
        private readonly orders: PostinoChannel<OrderCreated>
    ) {}

    async create() {
        const { success, error } = await this.orders.publish({ id: 42 });
        // broadcast to every live instance: this.orders.publish(payload, { broadcast: true })
        // safe to process again (DLQ / error queue dequeuer): this.orders.publish(payload, { retryable: true })
    }
}

@Module({
    imports: [PostinoModule.registerChannel("orders")],
    providers: [OrdersService]
})
export class OrdersModule {}
```

`publish(message, { retryable = false, broadcast = false })` **never throws**. It returns `{ success: boolean; error?: string }`.

`retryable` marks the message as safe to process again (**the handler must be idempotent**): the dead letter queue entry, and the error queue entry if the handler throws, are stored with `retry: true`. They are processed again only by the [dequeuer](#4-dequeuer-optional), when it is enabled on that queue. Otherwise nothing is retried.

It is ignored for broadcasts, which never go to the DLQ. The positional form `publish(message, retry, broadcast)` still works but is deprecated.

### 3. Subscribe

```ts
import { Injectable } from "@nestjs/common";
import { PostinoSubscribe, PostinoSubscriberHost } from "nestjs-redis-postino";

@Injectable()
@PostinoSubscriberHost()
export class OrdersSubscriber {
    @PostinoSubscribe("orders")
    async onOrderCreated(order: OrderCreated) {
        // ...
    }
}
```

- `@PostinoSubscriberHost()` marks the provider; `@PostinoSubscribe(channel)` marks the handler methods.
- One handler per channel per application: if two methods subscribe to the same channel, only the first one found is used.
- Handlers can be `async`; they are awaited.
- Handlers are wrapped in a try/catch. A failure is logged and stored in the error queue. Don't catch errors yourself if you want them in the error queue.
- Application bootstrap waits for the subscriptions. If Redis is unreachable, the handlers are subscribed as soon as the connection heals.
- Without any `@PostinoSubscribe` handler the subscriber opens no Redis connection (publish-only application).

### 4. Dequeuer (optional)

Enable it per queue with `dequeue`. It starts with the application and stops on shutdown:

```ts
PostinoModule.forRootAsync({
    imports: [AlertsModule],
    inject: [AlertsService],
    useFactory: (alerts: AlertsService) => ({
        // re-publish the retryable undelivered messages on their channel
        deadLetterQueue: { enable: true, dequeue: { enable: true } },
        // re-run the @PostinoSubscribe handler of this application, or use your own function:
        errorQueue: {
            enable: true,
            dequeue: {
                enable: true,
                exec: async (entry, { attempt }) =>
                    alerts.notify(entry, attempt), // return = success, throw = failure
                maxAttempts: 3
            }
        }
    })
});
```

- `exec: 'auto'` (default): dead letter queue → re-publish the message on its channel; error queue → re-run the `@PostinoSubscribe` handler of the channel in this application (an instance without it leaves the entry to the others).
- Each retryable entry is processed by one instance only. A failure re-queues it with `attempts + 1`, retried by any instance not before `intervalMs`; after `maxAttempts` it is kept with `retry: false` until its TTL. References of non-retryable or expired entries are removed from the list.
- An `exec` (or handler) running longer than `execTimeoutMs` (default 30 s) counts as a failed attempt; it is not cancelled.
- Runs are spaced by `intervalMs` (from the end of a run), never overlap, and the first one starts `intervalMs` after bootstrap.
- Inject `PostinoDequeuerService` to run it on demand: `await dequeuer.drain('errorQueue')`.

Details: [Dequeuer](https://www.npmjs.com/package/redis-postino#dequeuer).

## Options

| Option                                           | Default                                                              | Description                                                                                                                               |
| ------------------------------------------------ | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `connection.host` / `port`                       | `localhost` / `6379`                                                 | Redis server                                                                                                                              |
| `connection.username` / `password` / `db`        | –                                                                    | ACL credentials and database                                                                                                              |
| `connection.tls`                                 | –                                                                    | `true` or Node.js TLS options                                                                                                             |
| `connection.connectTimeout`                      | `5000`                                                               | ms                                                                                                                                        |
| `connection.keepAlive`                           | `5000`                                                               | TCP keep-alive initial delay in ms, `0` disables it                                                                                       |
| `connection.commandTimeout`                      | `3000`                                                               | ms a command may wait to be sent (e.g. while reconnecting), `0` disables it                                                               |
| `connection.reconnect`                           | `{ maxAttempts: 10, delayMs: 1000 }`                                 | linear backoff; after the last attempt the subscriber self-heals (5 s, doubling up to 60 s)                                               |
| `clientOptions`                                  | –                                                                    | raw node-redis client options, merged last                                                                                                |
| `cluster.rootNodes`                              | –                                                                    | enables Redis Cluster mode (experimental); seed nodes as `{ host, port }` or URLs (`host`/`port`/`db` ignored)                            |
| `cluster.useReplicas`                            | `false`                                                              | distribute read-only commands across replicas                                                                                             |
| `cluster.maxCommandRedirections`                 | `16`                                                                 | `MOVED` / `ASK` redirections followed per command                                                                                         |
| `cluster.nodeAddressMap`                         | –                                                                    | announced node address → reachable address (NAT, Docker, Kubernetes)                                                                      |
| `cluster.healthCheckIntervalMs`                  | `10000`                                                              | subscriber watchdog for the pub/sub connection, `0` disables it                                                                           |
| `cluster.clusterOptions`                         | –                                                                    | raw node-redis cluster options, merged last                                                                                               |
| `dispatchAndClose`                               | `false`                                                              | open a dedicated connection per publish and close it afterwards                                                                           |
| `deadLetterQueue`                                | `enable` **required**; `name: 'postino-dlq'`, `ttlInSeconds: 604800` | undelivered unicast messages                                                                                                              |
| `errorQueue`                                     | `enable` **required**; `name: 'postino-eq'`, `ttlInSeconds: 604800`  | messages whose handler threw                                                                                                              |
| `deadLetterQueue.dequeue` / `errorQueue.dequeue` | – (disabled)                                                         | `{ enable, exec: 'auto', intervalMs: 60000, batchSize: 100, maxAttempts: 5, execTimeoutMs: 30000 }`, see [Dequeuer](#4-dequeuer-optional) |

The queue formats and a reader example are in the [`redis-postino` README](https://www.npmjs.com/package/redis-postino#queues), the cluster details (including the [things to know](https://www.npmjs.com/package/redis-postino#things-to-know) before enabling it) in its [Redis Cluster](https://www.npmjs.com/package/redis-postino#redis-cluster) section.

## Changelog

See `CHANGELOG.md`, included in the package.

## License

MIT
