import { createClient } from "redis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    DEFAULT_DEQUEUE_OPTIONS,
    PostinoDequeuer,
    PostinoDequeuerFactory,
    PostinoPublisherFactory,
    PostinoSubscriberFactory,
    resolveOptions,
    type PostinoDequeueFunction,
    type PostinoDequeueOptionInput,
    type PostinoOptionsInput
} from "../src/index.js";
import { PostinoQueueFactory } from "../src/factories/postino-queue.factory.js";
import { PostinoQueue } from "../src/service-providers/postino-queue.service-provider.js";
import {
    createdClients,
    createMockLogger,
    fakeCreateClient,
    fakeStore,
    resetFakeClients
} from "./helpers/fake-redis.js";

vi.mock("redis", () => ({ createClient: vi.fn() }));

const DLQ = "postino-dlq";
const EQ = "postino-eq";

/** Writes an entry and its list reference, like PostinoQueue.addToQueue. */
function seed(list: string, id: string, entry: unknown) {
    const key = `${list}:${id}`;
    fakeStore.strings.set(
        key,
        typeof entry === "string" ? entry : JSON.stringify(entry)
    );
    fakeStore.lists.set(list, [...(fakeStore.lists.get(list) ?? []), key]);
    return key;
}

const stored = (key: string) => {
    const raw = fakeStore.strings.get(key);
    return raw === undefined ? undefined : JSON.parse(raw);
};

const dlqEntry = (retry: boolean, extra: object = {}) => ({
    channel: "orders",
    message: { n: 1 },
    retry,
    ...extra
});

const eqEntry = (retry: boolean, extra: object = {}) => ({
    subscribeChannel: "orders:instance-1",
    channel: "orders",
    message: JSON.stringify({
        id: "m",
        data: { n: 1 },
        retryable: retry || undefined
    }),
    error: { message: "failed" },
    retry,
    ...extra
});

describe("PostinoDequeuer", () => {
    let logger: ReturnType<typeof createMockLogger>;
    let publisher: { republish: ReturnType<typeof vi.fn> };
    let subscriber: {
        isSubscribed: ReturnType<typeof vi.fn>;
        execute: ReturnType<typeof vi.fn>;
    };
    const dequeuers: PostinoDequeuer[] = [];

    const create = (
        dlq?: PostinoDequeueOptionInput,
        eq?: PostinoDequeueOptionInput
    ) => {
        const options = resolveOptions({
            deadLetterQueue: { enable: true, ...(dlq ? { dequeue: dlq } : {}) },
            errorQueue: { enable: true, ...(eq ? { dequeue: eq } : {}) }
        });
        const dequeuer = new PostinoDequeuer(options, logger, {
            queue: new PostinoQueue(options, logger),
            publisher: publisher as any,
            subscriber: subscriber as any
        });
        dequeuers.push(dequeuer);
        return dequeuer;
    };

    beforeEach(() => {
        resetFakeClients();
        vi.mocked(createClient).mockImplementation(fakeCreateClient as any);
        logger = createMockLogger();
        publisher = { republish: vi.fn().mockResolvedValue({ success: true }) };
        subscriber = {
            isSubscribed: vi.fn().mockReturnValue(true),
            execute: vi.fn().mockResolvedValue(undefined)
        };
    });

    afterEach(async () => {
        await Promise.all(
            dequeuers
                .splice(0)
                .map((dequeuer) => dequeuer.onApplicationShutdown())
        );
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    describe("construction", () => {
        it("requires a publisher for the DLQ auto mode and a subscriber for the EQ auto mode", () => {
            const options = resolveOptions({
                deadLetterQueue: { enable: true, dequeue: { enable: true } },
                errorQueue: { enable: true, dequeue: { enable: true } }
            });
            const queue = new PostinoQueue(options, logger);

            expect(
                () =>
                    new PostinoDequeuer(options, logger, {
                        queue,
                        subscriber: subscriber as any
                    })
            ).toThrow(/requires a publisher/);
            expect(
                () =>
                    new PostinoDequeuer(options, logger, {
                        queue,
                        publisher: publisher as any
                    })
            ).toThrow(/requires a subscriber/);
        });

        it("does not require them with a custom exec", () => {
            const options = resolveOptions({
                deadLetterQueue: {
                    enable: true,
                    dequeue: {
                        enable: true,
                        exec: vi.fn<PostinoDequeueFunction<any>>()
                    }
                },
                errorQueue: {
                    enable: true,
                    dequeue: {
                        enable: true,
                        exec: vi.fn<PostinoDequeueFunction<any>>()
                    }
                }
            });

            expect(
                () =>
                    new PostinoDequeuer(options, logger, {
                        queue: new PostinoQueue(options, logger)
                    })
            ).not.toThrow();
        });
    });

    describe("dead letter queue, exec auto", () => {
        it("re-publishes a retryable entry and deletes it", async () => {
            const key = seed(DLQ, "a", dlqEntry(true));
            const dequeuer = create({ enable: true });

            await expect(dequeuer.drain("deadLetterQueue")).resolves.toEqual({
                succeeded: 1,
                requeued: 0,
                exhausted: 0,
                removed: 0,
                skipped: 0
            });

            expect(publisher.republish).toHaveBeenCalledWith({
                channel: "orders",
                payload: { n: 1 }
            });
            expect(fakeStore.lists.get(DLQ)).toEqual([]);
            expect(fakeStore.strings.has(key)).toBe(false);
        });

        it("removes the reference of non-retryable entries (D5) and keeps the entry key until its TTL", async () => {
            const key = seed(DLQ, "a", dlqEntry(false));
            const legacy = seed(DLQ, "b", { channel: "orders", message: 1 }); // no retry field

            const result = await create({ enable: true }).drain(
                "deadLetterQueue"
            );

            expect(result.removed).toBe(2);
            expect(publisher.republish).not.toHaveBeenCalled();
            expect(fakeStore.lists.get(DLQ)).toEqual([]);
            expect(fakeStore.strings.has(key)).toBe(true);
            expect(fakeStore.strings.has(legacy)).toBe(true);
        });

        it("removes the references of expired and unreadable entries", async () => {
            fakeStore.lists.set(DLQ, [`${DLQ}:expired`]);
            seed(DLQ, "bad", "{not json");
            seed(DLQ, "scalar", "42");

            const result = await create({ enable: true }).drain(
                "deadLetterQueue"
            );

            expect(result.removed).toBe(3);
            expect(fakeStore.lists.get(DLQ)).toEqual([]);
        });

        it("re-queues a failed entry with attempts + 1, at the tail, and does not retry it again in the same run", async () => {
            const key = seed(DLQ, "a", dlqEntry(true));
            seed(DLQ, "b", dlqEntry(false));
            publisher.republish.mockResolvedValue({
                success: false,
                error: "No active subscribers"
            });

            const result = await create({ enable: true }).drain(
                "deadLetterQueue"
            );

            expect(result).toEqual({
                succeeded: 0,
                requeued: 1,
                exhausted: 0,
                removed: 1,
                skipped: 0
            });
            expect(publisher.republish).toHaveBeenCalledTimes(1);
            expect(fakeStore.lists.get(DLQ)).toEqual([key]);
            expect(stored(key)).toEqual(
                dlqEntry(true, {
                    attempts: 1,
                    nextAttemptAt: expect.any(Number)
                })
            );
            expect(logger.warn).toHaveBeenCalledWith(
                expect.stringContaining(
                    "MessageId: a | Entry postino-dlq:a failed (attempt 1/5): Error: No active subscribers"
                )
            );
        });

        it("a throwing logger does not lose a failed entry: it is re-queued before the log", async () => {
            const key = seed(DLQ, "a", dlqEntry(true));
            publisher.republish.mockResolvedValue({ success: false });
            logger.warn.mockImplementation(() => {
                throw new Error("logger down");
            });

            await create({ enable: true }).drain("deadLetterQueue");

            expect(fakeStore.lists.get(DLQ)).toEqual([key]);
            expect(stored(key).attempts).toBe(1);
        });

        it("gives up after maxAttempts: entry kept with retry false and out of the list (D6)", async () => {
            const key = seed(DLQ, "a", dlqEntry(true, { attempts: 2 }));
            publisher.republish.mockResolvedValue({ success: false });

            const result = await create({ enable: true, maxAttempts: 3 }).drain(
                "deadLetterQueue"
            );

            expect(result.exhausted).toBe(1);
            expect(stored(key)).toEqual(dlqEntry(false, { attempts: 3 }));
            expect(fakeStore.lists.get(DLQ)).toEqual([]);
            expect(createdClients[0].set).toHaveBeenCalledWith(
                key,
                expect.any(String),
                { expiration: "KEEPTTL", condition: "XX" }
            );
        });

        it("retries across runs, not before intervalMs, until it succeeds", async () => {
            vi.useFakeTimers({ toFake: ["Date"] });
            const key = seed(DLQ, "a", dlqEntry(true));
            publisher.republish
                .mockResolvedValueOnce({ success: false })
                .mockResolvedValueOnce({ success: true });
            const dequeuer = create({ enable: true, intervalMs: 1000 });

            await dequeuer.drain("deadLetterQueue");
            expect(stored(key).nextAttemptAt).toBe(Date.now() + 1000);

            // not due yet: kept in place
            vi.setSystemTime(Date.now() + 999);
            await expect(
                dequeuer.drain("deadLetterQueue")
            ).resolves.toMatchObject({ skipped: 1 });
            expect(publisher.republish).toHaveBeenCalledTimes(1);

            vi.setSystemTime(Date.now() + 1);
            await dequeuer.drain("deadLetterQueue");

            expect(publisher.republish).toHaveBeenCalledTimes(2);
            expect(fakeStore.strings.has(key)).toBe(false);
            expect(fakeStore.lists.get(DLQ)).toEqual([]);
        });
    });

    describe("custom exec", () => {
        it("receives the entry and the context; returning means success", async () => {
            const exec = vi.fn();
            const key = seed(DLQ, "a", dlqEntry(true, { attempts: 1 }));

            const result = await create({ enable: true, exec }).drain(
                "deadLetterQueue"
            );

            expect(result.succeeded).toBe(1);
            expect(exec).toHaveBeenCalledWith(dlqEntry(true, { attempts: 1 }), {
                queue: "deadLetterQueue",
                key,
                messageId: "a",
                attempt: 2,
                maxAttempts: 5,
                logger
            });
            expect(publisher.republish).not.toHaveBeenCalled();
        });

        it("gets the published message id for an error queue entry, the entry id is in the key", async () => {
            const exec = vi.fn();
            const key = seed(EQ, "a", eqEntry(true));

            await create(undefined, { enable: true, exec }).drain("errorQueue");

            expect(exec).toHaveBeenCalledWith(
                expect.anything(),
                expect.objectContaining({ key, messageId: "m" })
            );
        });

        it("a rejection means failure", async () => {
            const key = seed(EQ, "a", eqEntry(true));

            const result = await create(undefined, {
                enable: true,
                exec: vi.fn().mockRejectedValue(new Error("nope"))
            }).drain("errorQueue");

            expect(result.requeued).toBe(1);
            expect(stored(key).attempts).toBe(1);
        });
    });

    describe("error queue, exec auto", () => {
        it("re-runs the local handler with the message data", async () => {
            const key = seed(EQ, "a", eqEntry(true));

            const result = await create(undefined, { enable: true }).drain(
                "errorQueue"
            );

            expect(result.succeeded).toBe(1);
            expect(subscriber.execute).toHaveBeenCalledWith("orders", { n: 1 });
            expect(fakeStore.strings.has(key)).toBe(false);
        });

        it("logs the original message id, the entry id is in the key", async () => {
            seed(EQ, "a", eqEntry(true));
            seed(EQ, "b", eqEntry(true));
            subscriber.execute
                .mockResolvedValueOnce(undefined)
                .mockRejectedValueOnce(new Error("nope"));

            await create(undefined, { enable: true }).drain("errorQueue");

            expect(logger.log).toHaveBeenCalledWith(
                expect.stringContaining(
                    `MessageId: m | Entry ${EQ}:a processed`
                )
            );
            expect(logger.warn).toHaveBeenCalledWith(
                expect.stringContaining(`MessageId: m | Entry ${EQ}:b failed`)
            );
        });

        it("logs only the entry id when the message has no id", async () => {
            seed(EQ, "a", eqEntry(true, { message: "not json" }));

            await create(undefined, {
                enable: true,
                exec: vi.fn().mockResolvedValue(undefined)
            }).drain("errorQueue");

            expect(logger.log).toHaveBeenCalledWith(
                expect.stringContaining(
                    `MessageId: a | Entry ${EQ}:a processed`
                )
            );
        });

        it("leaves the entry in place when this instance has no handler for the channel", async () => {
            const key = seed(EQ, "a", eqEntry(true));
            subscriber.isSubscribed.mockReturnValue(false);

            const result = await create(undefined, { enable: true }).drain(
                "errorQueue"
            );

            expect(result.skipped).toBe(1);
            expect(subscriber.execute).not.toHaveBeenCalled();
            expect(fakeStore.lists.get(EQ)).toEqual([key]);
            expect(stored(key).attempts).toBeUndefined();
        });

        it("extracts the channel from subscribeChannel for entries without channel", async () => {
            seed(EQ, "a", eqEntry(true, { channel: undefined }));

            await create(undefined, { enable: true }).drain("errorQueue");

            expect(subscriber.execute).toHaveBeenCalledWith("orders", { n: 1 });
        });

        it("a handler failure re-queues the entry", async () => {
            const key = seed(EQ, "a", eqEntry(true));
            subscriber.execute.mockRejectedValue(new Error("still failing"));

            const result = await create(undefined, { enable: true }).drain(
                "errorQueue"
            );

            expect(result.requeued).toBe(1);
            expect(stored(key)).toEqual(
                eqEntry(true, {
                    attempts: 1,
                    nextAttemptAt: expect.any(Number)
                })
            );
        });

        it("an entry without message counts as a failure", async () => {
            seed(EQ, "a", eqEntry(true, { message: null }));

            expect(
                (await create(undefined, { enable: true }).drain("errorQueue"))
                    .requeued
            ).toBe(1);
        });
    });

    describe("list walk", () => {
        it("pages through the list and reaches the entries behind the kept ones", async () => {
            subscriber.isSubscribed.mockImplementation(
                (channel: string) => channel === "orders"
            );
            ["a", "b", "c", "d", "e"].forEach((id) =>
                seed(EQ, id, eqEntry(true, { channel: "other" }))
            );
            seed(EQ, "f", eqEntry(false));
            seed(EQ, "g", eqEntry(true));

            const result = await create(undefined, {
                enable: true,
                batchSize: 2
            }).drain("errorQueue");

            expect(result).toEqual({
                succeeded: 1,
                requeued: 0,
                exhausted: 0,
                removed: 1,
                skipped: 5
            });
            expect(fakeStore.lists.get(EQ)).toHaveLength(5);
        });

        it("processes every entry once when several instances drain concurrently", async () => {
            const ids = Array.from({ length: 20 }, (_, i) => `m${i}`);
            ids.forEach((id) => seed(DLQ, id, dlqEntry(true)));

            await Promise.all([
                create({ enable: true }).drain("deadLetterQueue"),
                create({ enable: true }).drain("deadLetterQueue")
            ]);

            expect(publisher.republish).toHaveBeenCalledTimes(20);
            expect(fakeStore.lists.get(DLQ)).toEqual([]);
        });

        it("never throws: a Redis error interrupts the run and is logged", async () => {
            seed(DLQ, "a", dlqEntry(true));
            const dequeuer = create({ enable: true });
            await dequeuer.drain("deadLetterQueue"); // opens the connection
            seed(DLQ, "b", dlqEntry(true));
            createdClients[0].lRange.mockRejectedValueOnce(new Error("down"));

            await expect(dequeuer.drain("deadLetterQueue")).resolves.toEqual({
                succeeded: 0,
                requeued: 0,
                exhausted: 0,
                removed: 0,
                skipped: 0
            });
            expect(logger.error).toHaveBeenCalledWith(
                expect.stringContaining(
                    `Dequeuer run on ${DLQ} interrupted: Error: down`
                )
            );
        });

        it("returns an empty result when dequeue is not enabled on the queue", async () => {
            seed(DLQ, "a", dlqEntry(true));

            await expect(create().drain("deadLetterQueue")).resolves.toEqual({
                succeeded: 0,
                requeued: 0,
                exhausted: 0,
                removed: 0,
                skipped: 0
            });
            expect(fakeStore.lists.get(DLQ)).toHaveLength(1);
        });

        it("a concurrent drain on the same queue joins the run in progress", async () => {
            seed(DLQ, "a", dlqEntry(true));
            const dequeuer = create({ enable: true });

            const [first, second] = await Promise.all([
                dequeuer.drain("deadLetterQueue"),
                dequeuer.drain("deadLetterQueue")
            ]);

            expect(first).toBe(second);
            expect(publisher.republish).toHaveBeenCalledTimes(1);
        });
    });

    describe("review fixes (0366f5e)", () => {
        it("#1 another instance does not retry an entry before intervalMs (attempts are not burned N times faster)", async () => {
            const key = seed(DLQ, "a", dlqEntry(true));
            publisher.republish.mockResolvedValue({ success: false });

            await create({ enable: true }).drain("deadLetterQueue"); // instance A fails and re-queues
            const resultB = await create({ enable: true }).drain(
                "deadLetterQueue"
            ); // instance B, same interval

            expect(publisher.republish).toHaveBeenCalledTimes(1);
            expect(resultB).toMatchObject({ skipped: 1, requeued: 0 });
            expect(stored(key).attempts).toBe(1);
        });

        it("#2 re-reads the entry after the claim: an entry processed meanwhile by another instance is given back, not retried with stale attempts", async () => {
            const key = seed(DLQ, "a", dlqEntry(true, { attempts: 1 }));
            publisher.republish.mockResolvedValue({ success: false });
            const a = create({ enable: true });
            const b = create({ enable: true });
            const queueA = (a as any).queue as PostinoQueue;
            const claim = queueA.removeReference.bind(queueA);
            // B processes the entry between A's read and A's claim
            vi.spyOn(queueA, "removeReference").mockImplementationOnce(
                async (name, ref) => {
                    await b.drain("deadLetterQueue");
                    return claim(name, ref);
                }
            );

            await a.drain("deadLetterQueue");

            expect(publisher.republish).toHaveBeenCalledTimes(1); // only B
            expect(stored(key).attempts).toBe(2);
            expect(fakeStore.lists.get(DLQ)).toEqual([key]); // reference given back
        });

        it("#2 an entry deleted meanwhile by another instance is not processed", async () => {
            seed(DLQ, "a", dlqEntry(true));
            const a = create({ enable: true });
            const queueA = (a as any).queue as PostinoQueue;
            const claim = queueA.removeReference.bind(queueA);
            vi.spyOn(queueA, "removeReference").mockImplementationOnce(
                async (name, ref) => {
                    fakeStore.strings.delete(ref);
                    return claim(name, ref);
                }
            );

            await expect(a.drain("deadLetterQueue")).resolves.toMatchObject({
                removed: 1,
                succeeded: 0
            });
            expect(publisher.republish).not.toHaveBeenCalled();
        });

        it("#3 retries a failed write after the claim (Redis blip)", async () => {
            vi.useFakeTimers();
            const key = seed(DLQ, "a", dlqEntry(true));
            publisher.republish.mockResolvedValue({ success: false });
            const dequeuer = create({ enable: true });
            await dequeuer.drain("deadLetterQueue"); // opens the connection, re-queues once
            vi.setSystemTime(Date.now() + DEFAULT_DEQUEUE_OPTIONS.intervalMs);
            createdClients[0].multi.mockImplementationOnce(() => {
                throw new Error("blip");
            });

            const run = dequeuer.drain("deadLetterQueue");
            await vi.advanceTimersByTimeAsync(
                PostinoDequeuer.WRITE_RETRY_DELAY_MS
            );

            await expect(run).resolves.toMatchObject({ requeued: 1 });
            expect(stored(key).attempts).toBe(2);
            expect(fakeStore.lists.get(DLQ)).toEqual([key]);
        });

        it("#3 reports the orphaned entry when every write try fails", async () => {
            vi.useFakeTimers();
            seed(DLQ, "a", dlqEntry(true));
            publisher.republish.mockResolvedValue({ success: false });
            const dequeuer = create({ enable: true });
            await dequeuer.drain("deadLetterQueue");
            vi.setSystemTime(Date.now() + DEFAULT_DEQUEUE_OPTIONS.intervalMs);
            createdClients[0].multi.mockImplementation(() => {
                throw new Error("down");
            });

            const run = dequeuer.drain("deadLetterQueue");
            await vi.advanceTimersByTimeAsync(
                10 * PostinoDequeuer.WRITE_RETRY_DELAY_MS
            );

            await expect(run).resolves.toMatchObject({ requeued: 0 });
            expect(createdClients[0].multi).toHaveBeenCalledTimes(
                1 + PostinoDequeuer.WRITE_TRIES
            );
            expect(logger.error).toHaveBeenCalledWith(
                expect.stringContaining(
                    `Entry ${DLQ}:a: re-queue failed 3 times`
                )
            );
        });

        it("#5 giving up does not recreate an entry that expired meanwhile (SET XX)", async () => {
            const key = seed(DLQ, "a", dlqEntry(true));
            const exec = vi.fn(async () => {
                fakeStore.strings.delete(key); // TTL reached during the attempt
                throw new Error("failed");
            });

            await create({ enable: true, exec, maxAttempts: 1 }).drain(
                "deadLetterQueue"
            );

            expect(fakeStore.strings.has(key)).toBe(false);
            expect(createdClients[0].set).toHaveBeenCalledWith(
                key,
                expect.any(String),
                { expiration: "KEEPTTL", condition: "XX" }
            );
        });

        it("#7 a run only visits the references present when it started (constant inflow cannot keep it going)", async () => {
            seed(DLQ, "a", dlqEntry(true));
            seed(DLQ, "b", dlqEntry(true));
            let n = 0;
            const exec = vi.fn(async () => {
                n += 1;
                seed(DLQ, `new-${n}`, dlqEntry(true)); // a new failure arrives while the run is in progress
            });

            const result = await create({
                enable: true,
                exec,
                batchSize: 1
            }).drain("deadLetterQueue");

            expect(result.succeeded).toBe(2);
            expect(fakeStore.lists.get(DLQ)).toEqual([
                `${DLQ}:new-1`,
                `${DLQ}:new-2`
            ]);
        });

        it("exec timeout: a hanging exec counts as a failed attempt, its late rejection is not unhandled", async () => {
            vi.useFakeTimers();
            const unhandled = vi.fn();
            process.on("unhandledRejection", unhandled);
            try {
                const key = seed(DLQ, "a", dlqEntry(true));
                let rejectLate!: (err: Error) => void;
                const exec = vi.fn(
                    () =>
                        new Promise<void>((_, reject) => {
                            rejectLate = reject;
                        })
                );

                const run = create({
                    enable: true,
                    exec,
                    execTimeoutMs: 500
                }).drain("deadLetterQueue");
                await vi.advanceTimersByTimeAsync(500);

                await expect(run).resolves.toMatchObject({ requeued: 1 });
                expect(logger.warn).toHaveBeenCalledWith(
                    expect.stringContaining("exec timed out after 500ms")
                );
                expect(stored(key).attempts).toBe(1);

                rejectLate(new Error("late"));
                vi.useRealTimers();
                await new Promise((resolve) => {
                    setImmediate(resolve);
                });
                expect(unhandled).not.toHaveBeenCalled();
            } finally {
                process.off("unhandledRejection", unhandled);
            }
        });

        it("execTimeoutMs 0 disables the timeout", async () => {
            vi.useFakeTimers();
            let resolveLate!: () => void;
            const exec = vi.fn(
                () =>
                    new Promise<void>((resolve) => {
                        resolveLate = resolve;
                    })
            );
            seed(DLQ, "a", dlqEntry(true));

            const run = create({ enable: true, exec, execTimeoutMs: 0 }).drain(
                "deadLetterQueue"
            );
            await vi.advanceTimersByTimeAsync(
                10 * DEFAULT_DEQUEUE_OPTIONS.execTimeoutMs
            );
            resolveLate();

            await expect(run).resolves.toMatchObject({ succeeded: 1 });
        });
    });

    describe("scheduling", () => {
        it("a run that throws (e.g. a throwing logger) never rejects in the timer and the next run is still scheduled", async () => {
            vi.useFakeTimers();
            const unhandled = vi.fn();
            process.on("unhandledRejection", unhandled);
            try {
                const dequeuer = create({ enable: true, intervalMs: 1000 });
                await dequeuer.drain("deadLetterQueue"); // opens the queue connection (it logs) before the logger breaks
                dequeuer.start();
                seed(DLQ, "a", dlqEntry(true));
                // from now on every log throws: run 1 republishes 'a', then rejects (success log, then the log of its catch)
                const throwing = () => {
                    throw new Error("logger down");
                };
                logger.log.mockImplementation(throwing);
                logger.error.mockImplementation(throwing);

                await vi.advanceTimersByTimeAsync(1000); // run 1 rejects at its final log
                seed(DLQ, "b", dlqEntry(true));
                await vi.advanceTimersByTimeAsync(1000); // run 2 still happens
                vi.useRealTimers();
                await new Promise((resolve) => {
                    setImmediate(resolve); // lets Node report a possible unhandled rejection
                });

                expect(publisher.republish).toHaveBeenCalledTimes(2);
                expect(unhandled).not.toHaveBeenCalled();
            } finally {
                process.off("unhandledRejection", unhandled);
                logger.log.mockReset();
                logger.error.mockReset();
            }
        });

        it("does nothing when no queue has dequeue enabled", () => {
            vi.useFakeTimers();
            const dequeuer = create();

            dequeuer.start();

            expect(dequeuer.enabled).toBe(false);
            expect(vi.getTimerCount()).toBe(0);
        });

        it("runs every intervalMs after the previous run ended (setTimeout chain, no overlap)", async () => {
            vi.useFakeTimers();
            let release!: () => void;
            publisher.republish.mockImplementation(
                () =>
                    new Promise((resolve) => {
                        release = () => resolve({ success: true });
                    })
            );
            seed(DLQ, "a", dlqEntry(true));
            const dequeuer = create({ enable: true, intervalMs: 1000 });
            dequeuer.start();
            dequeuer.start(); // idempotent

            await vi.advanceTimersByTimeAsync(1000);
            expect(publisher.republish).toHaveBeenCalledTimes(1);

            // the run is blocked: time passes, no other run starts
            await vi.advanceTimersByTimeAsync(5000);
            expect(publisher.republish).toHaveBeenCalledTimes(1);

            release();
            await vi.advanceTimersByTimeAsync(0);
            seed(DLQ, "b", dlqEntry(true));

            // the next run starts intervalMs after the end of the previous one
            await vi.advanceTimersByTimeAsync(999);
            expect(publisher.republish).toHaveBeenCalledTimes(1);
            await vi.advanceTimersByTimeAsync(1);
            expect(publisher.republish).toHaveBeenCalledTimes(2);
            release();
            await vi.advanceTimersByTimeAsync(0);
        });

        it("stop clears the timers and waits for the run in progress", async () => {
            vi.useFakeTimers();
            let release!: () => void;
            publisher.republish.mockImplementation(
                () =>
                    new Promise((resolve) => {
                        release = () => resolve({ success: true });
                    })
            );
            const key = seed(DLQ, "a", dlqEntry(true));
            seed(DLQ, "b", dlqEntry(true));
            const dequeuer = create({ enable: true, intervalMs: 1000 });
            dequeuer.start();
            await vi.advanceTimersByTimeAsync(1000);

            let stopped = false;
            const stopping = dequeuer.stop().then(() => {
                stopped = true;
            });
            await vi.advanceTimersByTimeAsync(0);
            expect(stopped).toBe(false);

            release();
            await stopping;
            expect(fakeStore.strings.has(key)).toBe(false);
            expect(publisher.republish).toHaveBeenCalledTimes(1); // 'b' not started after stop
            await vi.advanceTimersByTimeAsync(5000);
            expect(publisher.republish).toHaveBeenCalledTimes(1); // no new run scheduled
            await expect(
                dequeuer.drain("deadLetterQueue")
            ).resolves.toMatchObject({ succeeded: 0 });
        });
    });
});

describe("PostinoDequeuerFactory", () => {
    const input = (dlqExec: unknown, eqExec: unknown): PostinoOptionsInput => ({
        deadLetterQueue: {
            enable: true,
            dequeue: { enable: true, exec: dlqExec as any }
        },
        errorQueue: {
            enable: true,
            dequeue: { enable: true, exec: eqExec as any }
        }
    });

    beforeEach(() => {
        PostinoDequeuerFactory.reset();
        vi.spyOn(PostinoQueueFactory, "getInstance").mockReturnValue({
            onApplicationShutdown: vi.fn()
        } as any);
    });

    afterEach(() => {
        PostinoDequeuerFactory.reset();
        vi.restoreAllMocks();
    });

    it("uses the publisher and subscriber singletons only for the auto mode", () => {
        const publisher = vi
            .spyOn(PostinoPublisherFactory, "getInstance")
            .mockReturnValue({} as any);
        const subscriber = vi
            .spyOn(PostinoSubscriberFactory, "getInstance")
            .mockReturnValue({} as any);

        PostinoDequeuerFactory.getInstance(
            input("auto", vi.fn()),
            createMockLogger()
        );

        expect(publisher).toHaveBeenCalledTimes(1);
        expect(subscriber).not.toHaveBeenCalled();
    });

    it("is a singleton", () => {
        const logger = createMockLogger();
        const first = PostinoDequeuerFactory.getInstance(
            input(vi.fn(), vi.fn()),
            logger
        );

        expect(
            PostinoDequeuerFactory.getInstance(input(vi.fn(), vi.fn()), logger)
        ).toBe(first);
        expect(first.enabled).toBe(true);
    });
});
