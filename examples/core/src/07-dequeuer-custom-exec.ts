/**
 * 07 — Dequeuer with a custom `exec` on the error queue, run on demand with `drain()`.
 *
 * The handler fails on a retryable message, so it lands in the error queue with `retry: true`.
 * A custom `exec` processes the entry: it fails on the first 2 attempts and succeeds on the 3rd.
 * Returning means success (the entry is deleted), throwing means failure (re-queued with `attempts + 1`,
 * not retried before `intervalMs`; after `maxAttempts` it is kept with `retry: false`).
 *
 *   npm run 07 -w examples/core
 */
import { setTimeout as sleep } from "node:timers/promises";
import {
    PostinoDequeuerFactory,
    PostinoPublisherFactory,
    PostinoSubscriberFactory,
    type PostinoErrorQueueEntry,
    type PostinoOptionsInput
} from "redis-postino";
import {
    exampleOptions,
    logger,
    queueNames,
    readQueue,
    resetQueues,
    step
} from "./shared.ts";

await resetQueues("07");
const { eq } = queueNames("07");
const base = exampleOptions("07");
const options: PostinoOptionsInput = {
    ...base,
    errorQueue: {
        ...base.errorQueue,
        dequeue: {
            enable: true,
            intervalMs: 500, // minimum delay between two attempts on the same entry
            maxAttempts: 5,
            exec: async (entry, { attempt, maxAttempts }) => {
                const { data } = JSON.parse(entry.message ?? "{}") as {
                    data?: unknown;
                };
                console.log(
                    `  exec attempt ${attempt}/${maxAttempts} for`,
                    data,
                    `(original error: ${entry.error.message})`
                );
                if (attempt < 3)
                    throw new Error("downstream service still unavailable");
                console.log("  exec succeeded");
            }
        }
    }
};

const publisher = PostinoPublisherFactory.getInstance(options, logger);
const subscriber = PostinoSubscriberFactory.getInstance(options, logger);
const dequeuer = PostinoDequeuerFactory.getInstance(options, logger);

await subscriber.subscribe("ex07-emails", async () => {
    throw new Error("SMTP timeout");
});

step("Publish a retryable message: the handler throws");
await publisher.publish(
    { channel: "ex07-emails", payload: { to: "someone@example.com" } },
    { retryable: true }
);
await sleep(300);

// no dequeuer.start(): the queue is processed only when drain() is called (e.g. from your own scheduler)
for (let run = 1; run <= 5; run += 1) {
    step(`drain('errorQueue') #${run}`);
    const result = await dequeuer.drain("errorQueue");
    console.log("  result:", result);
    const [first] = await readQueue<PostinoErrorQueueEntry>(eq);
    if (first?.entry)
        console.log(
            `  entry re-queued: attempts=${first.entry.attempts}, nextAttemptAt=+${(first.entry.nextAttemptAt ?? 0) - Date.now()}ms`
        );
    if (result.succeeded > 0) break;
    await sleep(600); // wait past nextAttemptAt
}

await dequeuer.onApplicationShutdown();
await publisher.onApplicationShutdown();
await subscriber.onApplicationShutdown();
