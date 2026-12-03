/**
 * 03 — Broadcast.
 *
 * With `{ broadcast: true }` the message is delivered to EVERY live instance of the channel.
 * `success` is true if at least one instance received it. Broadcasts never go to the dead letter queue.
 *
 *   npm run 03 -w examples/core
 */
import { PostinoPublisherFactory } from "redis-postino";
import { startInstances } from "./instances/launcher.ts";
import { exampleOptions, logger, step } from "./shared.ts";

step("Start 3 subscriber instances (child processes)");
const instances = await startInstances(3, "03", "ex03-cache-invalidation");

const publisher = PostinoPublisherFactory.getInstance(
    exampleOptions("03"),
    logger
);

step("Broadcast 2 messages");
for (const key of ["user:1", "user:2"]) {
    const result = await publisher.publish(
        { channel: "ex03-cache-invalidation", payload: { key } },
        { broadcast: true }
    );
    console.log(`  broadcast ${key} ->`, result);
}

await instances.waitForHandled(2 * 3);

step("Messages handled per instance (every instance got both)");
for (const [label, payloads] of instances.handled)
    console.log(`  ${label}: ${payloads.length}`);

await instances.stop();

step("Broadcast with no live instance");
console.log(
    "  ->",
    await publisher.publish(
        { channel: "ex03-cache-invalidation", payload: { key: "user:3" } },
        { broadcast: true }
    )
);

await publisher.onApplicationShutdown();
