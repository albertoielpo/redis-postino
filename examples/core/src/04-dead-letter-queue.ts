/**
 * 04 — Dead letter queue.
 *
 * A unicast message that no live instance receives is stored in the dead letter queue (DLQ):
 * the key of the entry is pushed to the Redis list `<queue>` and the entry is stored under `<queue>:<id>` with a TTL.
 * `retryable: true` is stored as `retry: true`: only those entries are processed again by the dequeuer (see 06).
 *
 *   npm run 04 -w examples/core
 */
import {
    PostinoPublisherFactory,
    type PostinoDeadLetterEntry
} from "redis-postino";
import {
    exampleOptions,
    logger,
    queueNames,
    readQueue,
    resetQueues,
    step
} from "./shared.ts";

interface Invoice {
    invoiceId: number;
}

await resetQueues("04");
const { dlq } = queueNames("04");
const publisher = PostinoPublisherFactory.getInstance(
    exampleOptions("04"),
    logger
);

step("Publish on a channel nobody subscribes to");
console.log(
    "  ->",
    await publisher.publish<Invoice>({
        channel: "ex04-invoices",
        payload: { invoiceId: 1 }
    })
);
console.log(
    "  ->",
    await publisher.publish<Invoice>(
        { channel: "ex04-invoices", payload: { invoiceId: 2 } },
        { retryable: true }
    )
);

step(`Entries of the dead letter queue "${dlq}"`);
for (const { key, entry } of await readQueue<PostinoDeadLetterEntry<Invoice>>(
    dlq
))
    console.log(`  ${key}`, entry);

console.log(
    `\n  Inspect them with: redis-cli LRANGE ${dlq} 0 -1   and   redis-cli GET <key>`
);

await publisher.onApplicationShutdown();
