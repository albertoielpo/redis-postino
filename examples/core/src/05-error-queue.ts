/**
 * 05 — Error queue.
 *
 * A handler that throws never stops the subscriber: the error is logged and the message is stored
 * in the error queue with the error. A message published with `retryable: true` gets `retry: true` there.
 *
 *   npm run 05 -w examples/core
 */
import { setTimeout as sleep } from "node:timers/promises";
import {
    PostinoPublisherFactory,
    PostinoSubscriberFactory,
    type PostinoErrorQueueEntry
} from "redis-postino";
import {
    exampleOptions,
    logger,
    queueNames,
    readQueue,
    resetQueues,
    step
} from "./shared.ts";

interface Payment {
    paymentId: number;
    amount: number;
}

await resetQueues("05");
const { eq } = queueNames("05");
const options = exampleOptions("05");
const subscriber = PostinoSubscriberFactory.getInstance(options, logger);
const publisher = PostinoPublisherFactory.getInstance(options, logger);

await subscriber.subscribe("ex05-payments", async (payment: Payment) => {
    if (payment.amount < 0) throw new Error(`invalid amount ${payment.amount}`);
    console.log(`  handler processed payment ${payment.paymentId}`);
});

step("Publish 3 payments: the 2nd and 3rd make the handler throw");
await publisher.publish<Payment>({
    channel: "ex05-payments",
    payload: { paymentId: 1, amount: 10 }
});
await publisher.publish<Payment>({
    channel: "ex05-payments",
    payload: { paymentId: 2, amount: -5 }
});
await publisher.publish<Payment>(
    { channel: "ex05-payments", payload: { paymentId: 3, amount: -7 } },
    { retryable: true }
);

await sleep(300); // the error queue is written after the handler fails

step(`Entries of the error queue "${eq}"`);
for (const { key, entry } of await readQueue<PostinoErrorQueueEntry>(eq)) {
    console.log(`  ${key}`, {
        channel: entry?.channel,
        message: entry?.message,
        retry: entry?.retry,
        error: entry?.error.message
    });
}

step("The subscriber still works");
await publisher.publish<Payment>({
    channel: "ex05-payments",
    payload: { paymentId: 4, amount: 20 }
});
await sleep(200);

await publisher.onApplicationShutdown();
await subscriber.onApplicationShutdown();
