/**
 * 08 — A long-running service with graceful shutdown.
 *
 * Publishes an order every second (chained setTimeout), handles it, runs the dequeuer on both queues,
 * and on Ctrl+C (SIGINT) or SIGTERM stops everything in order: dequeuer (waits for the run in progress),
 * publisher, subscriber. The process then exits by itself: no connection is left open.
 *
 *   npm run 08 -w examples/core   then press Ctrl+C
 */
import {
    PostinoDequeuerFactory,
    PostinoPublisherFactory,
    PostinoSubscriberFactory,
    type PostinoOptionsInput
} from "redis-postino";
import { exampleOptions, logger, step } from "./shared.ts";

const base = exampleOptions("08");
const options: PostinoOptionsInput = {
    ...base,
    deadLetterQueue: {
        ...base.deadLetterQueue,
        dequeue: { enable: true, intervalMs: 5000 }
    },
    errorQueue: {
        ...base.errorQueue,
        dequeue: { enable: true, intervalMs: 5000 }
    }
};

const publisher = PostinoPublisherFactory.getInstance(options, logger);
const subscriber = PostinoSubscriberFactory.getInstance(options, logger);
const dequeuer = PostinoDequeuerFactory.getInstance(options, logger);

await subscriber.subscribe(
    "ex08-orders",
    async (order: { orderId: number }) => {
        console.log(`  handled order ${order.orderId}`);
    }
);
dequeuer.start();

let orderId = 0;
let timer: NodeJS.Timeout | undefined;
let stopping = false;

// a chained setTimeout: the next publish is scheduled only after the previous one completed
function schedulePublish() {
    timer = setTimeout(async () => {
        orderId += 1;
        await publisher.publish(
            { channel: "ex08-orders", payload: { orderId } },
            { retryable: true }
        );
        if (!stopping) schedulePublish();
    }, 1000);
}

step("Running: press Ctrl+C to stop");
schedulePublish();

async function shutdown(signal: string) {
    step(`${signal} received: shutting down`);
    stopping = true;
    clearTimeout(timer);
    await dequeuer.onApplicationShutdown(); // waits for the run in progress (at most 10 s)
    await publisher.onApplicationShutdown();
    await subscriber.onApplicationShutdown();
    console.log(
        "  done: the process exits once nothing is left in the event loop"
    );
}

process.once("SIGINT", (signal) => {
    void shutdown(signal);
});
process.once("SIGTERM", (signal) => {
    void shutdown(signal);
});
