/**
 * Helpers shared by the examples: Redis connection, logger, per-example options and queue utilities.
 * Nothing here is needed to use redis-postino: copy the options inline in your own code.
 */
import { createClient } from "redis";
import type { PostinoLoggerInput, PostinoOptionsInput } from "redis-postino";

export const connection = {
    host: process.env.REDIS_HOST ?? "localhost",
    port: Number(process.env.REDIS_PORT ?? 6379)
};

const verbose = Boolean(process.env.VERBOSE);

/** `console` for the library: warnings and errors always, informational and debug messages only with `VERBOSE=1`. */
export const logger: PostinoLoggerInput = {
    log: (message) => {
        if (verbose) console.log(`  [postino] ${message}`);
    },
    debug: (message) => {
        if (verbose) console.debug(`  [postino] debug ${message}`);
    },
    warn: (message) => console.warn(`  [postino] WARN ${message}`),
    error: (message) => console.error(`  [postino] ERROR ${message}`)
};

/** Queue names of an example: every example uses its own queues, so they never see each other's entries. */
export const queueNames = (example: string) => ({
    dlq: `examples-${example}-dlq`,
    eq: `examples-${example}-eq`
});

/** Minimal options of an example: both queues enabled, with names of their own and a 1-hour TTL. */
export function exampleOptions(example: string): PostinoOptionsInput {
    const { dlq, eq } = queueNames(example);
    return {
        connection,
        deadLetterQueue: { enable: true, name: dlq, ttlInSeconds: 3600 },
        errorQueue: { enable: true, name: eq, ttlInSeconds: 3600 }
    };
}

/** Deletes the queue lists and entries left by a previous run of the example. */
export async function resetQueues(example: string) {
    const redis = await createClient({ socket: connection }).connect();
    try {
        const keys: string[] = [];
        for await (const batch of redis.scanIterator({
            MATCH: `examples-${example}-*`,
            COUNT: 100
        }))
            keys.push(...batch);
        if (keys.length > 0) await redis.del(keys);
    } finally {
        await redis.close();
    }
}

/** Reads the entries of a queue without removing them (`LRANGE` + `GET`), so that they can still be inspected with redis-cli. */
export async function readQueue<E>(
    queue: string
): Promise<{ key: string; entry: E | null }[]> {
    const redis = await createClient({ socket: connection }).connect();
    try {
        const keys = await redis.lRange(queue, 0, -1);
        return await Promise.all(
            keys.map(async (key) => {
                const value = await redis.get(key);
                return {
                    key,
                    entry: value === null ? null : (JSON.parse(value) as E)
                };
            })
        );
    } finally {
        await redis.close();
    }
}

/** Prints a section title. */
export function step(title: string) {
    console.log(`\n▶ ${title}`);
}
