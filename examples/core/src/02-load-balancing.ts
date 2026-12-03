/**
 * 02 — Load-balanced unicast across instances.
 *
 * Three subscriber processes listen on the same channel. Each message goes to ONE random live instance
 * (at-most-once): the counts per instance vary between runs, their sum is always the number of messages.
 *
 *   npm run 02 -w examples/core
 *
 * To start the instances yourself, run in 2-3 terminals:
 *   npm run instance -w examples/core -- 02 ex02-orders
 * and then: npm run 02 -w examples/core -- --publish-only
 */
import { PostinoPublisherFactory } from "redis-postino";
import { type Instances, startInstances } from "./instances/launcher.ts";
import { exampleOptions, logger, step } from "./shared.ts";

const MESSAGES = 9;
const publishOnly = process.argv.includes("--publish-only");

let instances: Instances | undefined;
if (!publishOnly) {
    step("Start 3 subscriber instances (child processes)");
    instances = await startInstances(3, "02", "ex02-orders");
}

const publisher = PostinoPublisherFactory.getInstance(
    exampleOptions("02"),
    logger
);

step(`Publish ${MESSAGES} orders`);
for (let id = 1; id <= MESSAGES; id += 1) {
    const { success } = await publisher.publish({
        channel: "ex02-orders",
        payload: { orderId: id }
    });
    if (!success)
        console.log(
            `  order ${id} not delivered (no live instance): it went to the dead letter queue`
        );
}

if (instances) {
    await instances.waitForHandled(MESSAGES);

    step("Messages handled per instance");
    for (const [label, payloads] of instances.handled)
        console.log(`  ${label}: ${payloads.length}`);

    await instances.stop();
}

await publisher.onApplicationShutdown();
