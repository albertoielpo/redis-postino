import { createClient } from "redis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveOptions } from "../src/index.js";
import { PostinoQueue } from "../src/service-providers/postino-queue.service-provider.js";
import {
    createdClients,
    createMockLogger,
    fakeCreateClient,
    fakeStore,
    resetFakeClients
} from "./helpers/fake-redis.js";
import { QUEUES, withQueues } from "./helpers/options.js";

vi.mock("redis", () => ({ createClient: vi.fn() }));

const queueOption = { enable: true, name: "dlq", ttlInSeconds: 100 };

describe("PostinoQueue", () => {
    let logger: ReturnType<typeof createMockLogger>;
    let queue: PostinoQueue;

    beforeEach(() => {
        resetFakeClients();
        vi.mocked(createClient).mockImplementation(fakeCreateClient as any);
        logger = createMockLogger();
        queue = new PostinoQueue(resolveOptions(QUEUES), logger);
    });

    afterEach(async () => {
        await queue.onApplicationShutdown();
        vi.useRealTimers();
    });

    it("does not connect when the queue is disabled", async () => {
        await queue.addToQueue({ ...queueOption, enable: false }, "id", {});

        expect(createdClients).toHaveLength(0);
    });

    it("logs the published message id when the entry has an id of its own", async () => {
        await queue.addToQueue(queueOption, "entry-1", {}, "msg-1");

        expect(logger.debug).toHaveBeenCalledWith(
            expect.stringContaining(
                "MessageId: msg-1 | Adding message entry-1 to dlq queue"
            )
        );
    });

    // regression(H5c): entries are namespaced as `${name}:${messageId}`
    it("regression(H5c): writes the entry and the list reference in a MULTI", async () => {
        await queue.addToQueue(queueOption, "msg-1", {
            channel: "c",
            message: { a: 1 },
            retry: false
        });

        expect(createdClients).toHaveLength(1);
        expect(createdClients[0].multiCalls).toEqual([
            [
                "setEx",
                "dlq:msg-1",
                100,
                JSON.stringify({
                    channel: "c",
                    message: { a: 1 },
                    retry: false
                })
            ],
            ["rPush", "dlq", "dlq:msg-1"],
            ["expire", "dlq", 100]
        ]);
    });

    it("reuses the connection between calls", async () => {
        await queue.addToQueue(queueOption, "1", {});
        await queue.addToQueue(queueOption, "2", {});

        expect(createdClients).toHaveLength(1);
    });

    it("never throws, errors are logged", async () => {
        vi.mocked(createClient).mockImplementationOnce((opts: any) => {
            const client = fakeCreateClient(opts);
            client.connect.mockRejectedValue(new Error("down"));
            return client as any;
        });

        await expect(
            queue.addToQueue(queueOption, "x", {})
        ).resolves.toBeUndefined();
        expect(logger.error).toHaveBeenCalledWith(
            expect.stringContaining(
                "An error occurred while adding message x on queue dlq: Error: down"
            )
        );
    });

    // regression(H1): the idle timer must have an explicit delay (it used to fire immediately)
    it("regression(H1): closes the idle connection only after MAX_CONNECTION_TIME", async () => {
        vi.useFakeTimers();
        await queue.addToQueue(queueOption, "1", {});
        const client = createdClients[0];

        await vi.advanceTimersByTimeAsync(PostinoQueue.MAX_CONNECTION_TIME - 1);
        expect(client.close).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(client.close).toHaveBeenCalledTimes(1);
    });

    // regression(H5c): after the idle close a new connection is created
    it("regression(H5c): reconnects after the idle close", async () => {
        vi.useFakeTimers();
        await queue.addToQueue(queueOption, "1", {});
        await vi.advanceTimersByTimeAsync(PostinoQueue.MAX_CONNECTION_TIME);

        await queue.addToQueue(queueOption, "2", {});

        expect(createdClients).toHaveLength(2);
    });

    // regression(H4): shutdown clears the idle timer
    it("regression(H4): shutdown clears the idle timer and closes the connection", async () => {
        vi.useFakeTimers();
        await queue.addToQueue(queueOption, "1", {});
        const client = createdClients[0];

        await queue.onApplicationShutdown();
        expect(client.close).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    describe("after shutdown (singleton reused, or a late dequeuer write)", () => {
        it("still writes, but closes the connection right after: nothing keeps the process alive", async () => {
            vi.useFakeTimers();
            await queue.onApplicationShutdown();

            await queue.addToQueue(queueOption, "late", { retry: true });

            expect(fakeStore.lists.get("dlq")).toEqual(["dlq:late"]);
            expect(createdClients).toHaveLength(1);
            expect(createdClients[0].close).toHaveBeenCalledTimes(1);
            expect(vi.getTimerCount()).toBe(0); // no idle timer either
        });

        it("closes only when the last concurrent operation is done", async () => {
            await queue.addToQueue(queueOption, "a", {});
            await queue.onApplicationShutdown();

            await Promise.all([
                queue.getEntry("dlq:a"),
                queue.listLength("dlq"),
                queue.readKeys("dlq", 0, -1)
            ]);

            const reopened = createdClients[1];
            expect(reopened.get).toHaveBeenCalledTimes(1);
            expect(reopened.close).toHaveBeenCalledTimes(1);
        });

        it("a recreated application keeps working: every later write succeeds", async () => {
            await queue.onApplicationShutdown();

            await queue.addToQueue(queueOption, "1", {});
            await queue.addToQueue(queueOption, "2", {});

            expect(fakeStore.lists.get("dlq")).toEqual(["dlq:1", "dlq:2"]);
            createdClients.forEach((client) =>
                expect(client.isOpen).toBe(false)
            );
        });
    });

    describe("dequeuer primitives", () => {
        beforeEach(async () => {
            await queue.addToQueue(queueOption, "a", { retry: true });
            await queue.addToQueue(queueOption, "b", { retry: false });
        });

        it("reads the list references", async () => {
            await expect(queue.readKeys("dlq", 0, 0)).resolves.toEqual([
                "dlq:a"
            ]);
            await expect(queue.readKeys("dlq", 0, 9)).resolves.toEqual([
                "dlq:a",
                "dlq:b"
            ]);
        });

        it("reads an entry: parsed, null when expired, undefined when not JSON", async () => {
            fakeStore.strings.set("dlq:bad", "{");

            await expect(queue.getEntry("dlq:a")).resolves.toEqual({
                retry: true
            });
            await expect(queue.getEntry("dlq:gone")).resolves.toBeNull();
            await expect(queue.getEntry("dlq:bad")).resolves.toBeUndefined();
        });

        it("removeReference returns true only for the caller that removed it (claim)", async () => {
            const results = await Promise.all([
                queue.removeReference("dlq", "dlq:a"),
                queue.removeReference("dlq", "dlq:a")
            ]);

            expect(results.sort()).toEqual([false, true]);
            expect(fakeStore.lists.get("dlq")).toEqual(["dlq:b"]);
            expect(fakeStore.strings.has("dlq:a")).toBe(true);
        });

        it("requeue rewrites the entry with a fresh TTL and pushes it to the tail", async () => {
            await queue.removeReference("dlq", "dlq:a");
            createdClients[0].multiCalls.length = 0;

            await queue.requeue(queueOption, "dlq:a", {
                retry: true,
                attempts: 1
            });

            expect(createdClients[0].multiCalls).toEqual([
                [
                    "setEx",
                    "dlq:a",
                    100,
                    JSON.stringify({ retry: true, attempts: 1 })
                ],
                ["rPush", "dlq", "dlq:a"],
                ["expire", "dlq", 100]
            ]);
            expect(fakeStore.lists.get("dlq")).toEqual(["dlq:b", "dlq:a"]);
        });

        it("updateEntry keeps the TTL and does not touch the list", async () => {
            await queue.updateEntry("dlq:a", { retry: false });

            expect(createdClients[0].set).toHaveBeenCalledWith(
                "dlq:a",
                JSON.stringify({ retry: false }),
                { expiration: "KEEPTTL", condition: "XX" }
            );
            expect(fakeStore.lists.get("dlq")).toEqual(["dlq:a", "dlq:b"]);
        });

        it("listLength returns the number of references", async () => {
            await expect(queue.listLength("dlq")).resolves.toBe(2);
            await expect(queue.listLength("none")).resolves.toBe(0);
        });

        it("pushReference pushes the reference back to the tail without touching the entry", async () => {
            await queue.removeReference("dlq", "dlq:a");
            createdClients[0].multiCalls.length = 0;

            await queue.pushReference("dlq", "dlq:a");

            expect(fakeStore.lists.get("dlq")).toEqual(["dlq:b", "dlq:a"]);
            expect(createdClients[0].multiCalls).toEqual([]);
            expect(createdClients[0].set).not.toHaveBeenCalled();
        });

        it("updateEntry does not recreate an entry that expired (XX)", async () => {
            fakeStore.strings.delete("dlq:a");

            await queue.updateEntry("dlq:a", { retry: false });

            expect(fakeStore.strings.has("dlq:a")).toBe(false);
        });

        it("deleteEntry deletes the key", async () => {
            await queue.deleteEntry("dlq:a");

            expect(fakeStore.strings.has("dlq:a")).toBe(false);
        });

        it("throws on Redis errors (unlike addToQueue)", async () => {
            createdClients[0].get.mockRejectedValueOnce(new Error("down"));

            await expect(queue.getEntry("dlq:a")).rejects.toThrow("down");
        });
    });
});
