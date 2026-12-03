/**
 * Starts N subscriber instances as child processes (the factories are process-wide singletons,
 * so two instances of a service are two processes) and collects what each one handled.
 */
import { type ChildProcess, fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import type { InstanceMessage } from "./subscriber-instance.ts";

const instanceFile = fileURLToPath(
    new URL("./subscriber-instance.ts", import.meta.url)
);

export interface Instances {
    /** Payloads handled, by instance label. */
    handled: Map<string, unknown[]>;
    /** Resolves once `count` messages have been handled in total, or after `timeoutMs`. */
    waitForHandled(count: number, timeoutMs?: number): Promise<void>;
    stop(): Promise<void>;
}

export async function startInstances(
    count: number,
    example: string,
    channel: string
): Promise<Instances> {
    const handled = new Map<string, unknown[]>();
    let total = 0;
    let onHandled = () => {};

    const record = (message: InstanceMessage) => {
        if (message.type !== "handled") return;
        handled.get(message.label)?.push(message.payload);
        total += 1;
        onHandled();
    };

    const children: ChildProcess[] = [];
    for (let i = 1; i <= count; i += 1) {
        const label = `instance ${i}`;
        handled.set(label, []);
        const child = fork(instanceFile, [example, channel, label]);
        child.on("message", record);
        children.push(child);
    }

    // wait until every instance has subscribed
    await Promise.all(
        children.map(async (child) => {
            for (;;) {
                const [message] = (await once(child, "message")) as [
                    InstanceMessage
                ];
                if (message.type === "ready") return;
            }
        })
    );

    return {
        handled,
        waitForHandled: (expected, timeoutMs = 5000) =>
            new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, timeoutMs);
                onHandled = () => {
                    if (total < expected) return;
                    clearTimeout(timer);
                    resolve();
                };
                onHandled();
            }),
        stop: async () => {
            await Promise.all(
                children.map(async (child) => {
                    const exited = once(child, "exit");
                    child.send("stop");
                    await exited;
                })
            );
        }
    };
}
