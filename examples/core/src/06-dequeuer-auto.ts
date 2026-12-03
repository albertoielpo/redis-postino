/**
 * 06 — Dequeuer with `exec: 'auto'` on the dead letter queue.
 *
 * A retryable order is published while no instance is subscribed: it goes to the DLQ.
 * The dequeuer runs every 2 s and re-publishes it on its channel. The first attempt fails (still nobody listening)
 * and the entry is re-queued with `attempts: 1`; the subscriber starts after 3 s and a later attempt delivers it.
 *
 *   npm run 06 -w examples/core   (about 5-10 s)
 */
import { setTimeout as sleep } from "node:timers/promises";
import {
    PostinoDequeuerFactory,
    PostinoPublisherFactory,
    PostinoSubscriberFactory,
    type PostinoOptionsInput
} from "redis-postino";
import { exampleOptions, logger, resetQueues, step } from "./shared.ts";

await resetQueues("06");
const base = exampleOptions("06");
const options: PostinoOptionsInput = {
    ...base,
    deadLetterQueue: {
        ...base.deadLetterQueue,
        dequeue: { enable: true, exec: "auto", intervalMs: 2000 }
    }
};

// the factories are singletons: create them all with the same options (the dequeuer reuses the publisher)
const publisher = PostinoPublisherFactory.getInstance(options, logger);
const subscriber = PostinoSubscriberFactory.getInstance(options, logger);
const dequeuer = PostinoDequeuerFactory.getInstance(options, logger);

const started = Date.now();
const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1)}s`;

step("Publish a retryable order with no subscriber");
console.log(
    `  [${elapsed()}] ->`,
    await publisher.publish(
        { channel: "ex06-orders", payload: { orderId: 7 } },
        { retryable: true }
    )
);

step("Start the dequeuer (a run every 2 s)");
dequeuer.start();

await sleep(3000);
step(`Subscribe after ${elapsed()}`);
const delivered = new Promise<void>((resolve) => {
    void subscriber.subscribe(
        "ex06-orders",
        async (order: { orderId: number }) => {
            console.log(
                `  [${elapsed()}] handler received order ${order.orderId}, re-published by the dequeuer`
            );
            resolve();
        }
    );
});

await Promise.race([delivered, sleep(20000)]);

step("Shutdown");
await dequeuer.onApplicationShutdown();
await publisher.onApplicationShutdown();
await subscriber.onApplicationShutdown();
