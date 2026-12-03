/**
 * One subscriber instance (one process) of a service listening on a channel.
 *
 * Started by the launchers of examples 02 and 03, or by hand in several terminals:
 *   npm run instance -w examples/core -- 02 ex02-orders
 * then publish from another terminal (npm run 02 -w examples/core -- --publish-only).
 */
import { PostinoSubscriberFactory } from "redis-postino";
import { exampleOptions, logger } from "../shared.ts";

const [example = "02", channel = "ex02-orders", label = `pid ${process.pid}`] =
    process.argv.slice(2);

/** Messages exchanged with the launcher over IPC (only when started with `fork`). */
export type InstanceMessage =
    { type: "ready" } | { type: "handled"; label: string; payload: unknown };

const send = (message: InstanceMessage) => process.send?.(message);

const subscriber = PostinoSubscriberFactory.getInstance(
    exampleOptions(example),
    logger
);

await subscriber.subscribe(channel, async (payload: unknown) => {
    console.log(`  [${label}] handled ${JSON.stringify(payload)}`);
    send({ type: "handled", label, payload });
});

console.log(`  [${label}] subscribed to "${channel}"`);
send({ type: "ready" });

async function shutdown() {
    await subscriber.onApplicationShutdown();
    process.disconnect?.();
}

// stopped by the launcher ('stop' over IPC) or by Ctrl+C
process.on("message", (message) => {
    if (message === "stop") void shutdown();
});
process.once("SIGINT", () => {
    void shutdown();
});
process.once("SIGTERM", () => {
    void shutdown();
});
