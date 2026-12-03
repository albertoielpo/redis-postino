import { createClient } from "redis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PostinoSubscriber, resolveOptions } from "../src/index.js";
import { PostinoQueueFactory } from "../src/factories/postino-queue.factory.js";
import {
    clientsOf,
    createMockLogger,
    fakeCreateClient,
    flush,
    resetFakeClients
} from "./helpers/fake-redis.js";
import { QUEUES, withQueues } from "./helpers/options.js";

vi.mock("redis", () => ({ createClient: vi.fn() }));

const message = (data: unknown, id = "msg-1") => JSON.stringify({ id, data });

describe("PostinoSubscriber", () => {
    let logger: ReturnType<typeof createMockLogger>;
    let queue: {
        addToQueue: ReturnType<typeof vi.fn>;
        onApplicationShutdown: ReturnType<typeof vi.fn>;
    };
    let subscriber: PostinoSubscriber;

    const instanceChannel = (channel: string) =>
        `${channel}:${(subscriber as any).INSTANCE_ID}`;
    const current = () => clientsOf("subscriber").at(-1)!;

    beforeEach(() => {
        resetFakeClients();
        vi.mocked(createClient).mockImplementation(fakeCreateClient as any);
        logger = createMockLogger();
        queue = {
            addToQueue: vi.fn().mockResolvedValue(undefined),
            onApplicationShutdown: vi.fn().mockResolvedValue(undefined)
        };
        vi.spyOn(PostinoQueueFactory, "getInstance").mockReturnValue(
            queue as any
        );
    });

    afterEach(async () => {
        await subscriber?.onApplicationShutdown();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("opens no connection until the first subscribe", async () => {
        subscriber = new PostinoSubscriber(resolveOptions(QUEUES), logger);
        await flush();

        expect(clientsOf("subscriber")).toHaveLength(0);
        expect(subscriber.isSubscribed("orders")).toBe(false);
        await expect(subscriber.execute("orders", {})).rejects.toThrow(
            /No handler registered/
        );
    });

    it("shuts down cleanly without ever connecting", async () => {
        vi.useFakeTimers();
        subscriber = new PostinoSubscriber(resolveOptions(QUEUES), logger);

        await subscriber.onApplicationShutdown();

        expect(clientsOf("subscriber")).toHaveLength(0);
        expect(queue.onApplicationShutdown).toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
    });

    it("connects on the first subscribe with a client named after the instance, and reuses it afterwards", async () => {
        subscriber = new PostinoSubscriber(resolveOptions(QUEUES), logger);

        await subscriber.subscribe("orders", vi.fn());
        await subscriber.subscribe("users", vi.fn());

        expect(clientsOf("subscriber")).toHaveLength(1);
        expect(current().connect).toHaveBeenCalledTimes(1);
        expect(current().options.name).toBe(
            `postino:subscriber:${(subscriber as any).INSTANCE_ID}`
        );
    });

    it("shares one connection between concurrent first subscribes", async () => {
        subscriber = new PostinoSubscriber(resolveOptions(QUEUES), logger);

        await expect(
            Promise.all([
                subscriber.subscribe("orders", vi.fn()),
                subscriber.subscribe("users", vi.fn())
            ])
        ).resolves.toEqual([true, true]);

        expect(clientsOf("subscriber")).toHaveLength(1);
    });

    it("never connects when subscribing after shutdown", async () => {
        subscriber = new PostinoSubscriber(resolveOptions(QUEUES), logger);
        await subscriber.onApplicationShutdown();

        await expect(subscriber.subscribe("orders", vi.fn())).resolves.toBe(
            false
        );

        expect(clientsOf("subscriber")).toHaveLength(0);
        expect(subscriber.isSubscribed("orders")).toBe(false);
    });

    it("subscribes to the instance channel and runs the handler with the message data", async () => {
        subscriber = new PostinoSubscriber(resolveOptions(QUEUES), logger);
        const handler = vi.fn();

        await expect(subscriber.subscribe("orders", handler)).resolves.toBe(
            true
        );
        await current().deliver(instanceChannel("orders"), message({ n: 1 }));

        expect(subscriber.isSubscribed("orders")).toBe(true);
        expect(current().subscribe).toHaveBeenCalledWith(
            instanceChannel("orders"),
            expect.any(Function)
        );
        expect(handler).toHaveBeenCalledWith({ n: 1 });
    });

    // regression: a handler with a typed payload compiled only as `(message: object) => ...` (checked by tsc -p packages/core)
    it("accepts handlers typed with their own payload, one type per channel", async () => {
        subscriber = new PostinoSubscriber(resolveOptions(QUEUES), logger);
        const orders: number[] = [];
        const users: string[] = [];

        await subscriber.subscribe("orders", (order: { id: number }) => {
            orders.push(order.id);
        });
        await subscriber.subscribe<{ name: string }>("users", (user) => {
            users.push(user.name);
        });
        await current().deliver(instanceChannel("orders"), message({ id: 42 }));
        await current().deliver(
            instanceChannel("users"),
            message({ name: "ada" }, "msg-2")
        );

        expect(orders).toEqual([42]);
        expect(users).toEqual(["ada"]);
    });

    it("awaits async handlers", async () => {
        subscriber = new PostinoSubscriber(resolveOptions(QUEUES), logger);
        let done = false;
        await subscriber.subscribe("orders", async () => {
            await flush();
            done = true;
        });

        await current().deliver(instanceChannel("orders"), message({}));

        expect(done).toBe(true);
    });

    it('rejects channel names containing ":" without registering them', async () => {
        subscriber = new PostinoSubscriber(resolveOptions(QUEUES), logger);

        await expect(subscriber.subscribe("bad:name", vi.fn())).resolves.toBe(
            false
        );
        expect(subscriber.isSubscribed("bad:name")).toBe(false);
    });

    // regression(H2) + B5: error queue payload { subscribeChannel, message, error } with real error details
    it("regression(H2): sends failed executions to the error queue", async () => {
        subscriber = new PostinoSubscriber(resolveOptions(QUEUES), logger);
        await subscriber.subscribe("orders", () => {
            throw new Error("handler failed");
        });
        const raw = message({ n: 1 });

        await current().deliver(instanceChannel("orders"), raw);

        expect(queue.addToQueue).toHaveBeenCalledWith(
            resolveOptions(QUEUES).errorQueue,
            expect.any(String),
            {
                subscribeChannel: instanceChannel("orders"),
                channel: "orders",
                message: raw,
                error: {
                    name: "Error",
                    message: "handler failed",
                    stack: expect.any(String)
                },
                retry: false
            },
            JSON.parse(raw).id
        );
    });

    it("copies the retryable flag of the wire message into the error queue entry", async () => {
        subscriber = new PostinoSubscriber(resolveOptions(QUEUES), logger);
        await subscriber.subscribe("orders", () => {
            throw new Error("handler failed");
        });

        await current().deliver(
            instanceChannel("orders"),
            JSON.stringify({ id: "m", data: {}, retryable: true })
        );

        expect(queue.addToQueue).toHaveBeenCalledWith(
            expect.anything(),
            expect.any(String),
            expect.objectContaining({ channel: "orders", retry: true }),
            "m"
        );
    });

    describe("execute (dequeuer)", () => {
        it("runs the registered handler with the data", async () => {
            subscriber = new PostinoSubscriber(resolveOptions(QUEUES), logger);
            const handler = vi.fn();
            await subscriber.subscribe("orders", handler);

            await subscriber.execute("orders", { n: 1 });

            expect(handler).toHaveBeenCalledWith({ n: 1 });
        });

        it("throws the handler error without writing to the error queue", async () => {
            subscriber = new PostinoSubscriber(resolveOptions(QUEUES), logger);
            await subscriber.subscribe("orders", async () => {
                throw new Error("still failing");
            });

            await expect(subscriber.execute("orders", {})).rejects.toThrow(
                "still failing"
            );
            expect(queue.addToQueue).not.toHaveBeenCalled();
        });

        it("throws when no handler is registered for the channel", async () => {
            subscriber = new PostinoSubscriber(resolveOptions(QUEUES), logger);

            await expect(subscriber.execute("orders", {})).rejects.toThrow(
                /No handler registered for channel orders/
            );
        });
    });

    it("sends unparsable messages to the error queue", async () => {
        subscriber = new PostinoSubscriber(resolveOptions(QUEUES), logger);
        await subscriber.subscribe("orders", vi.fn());

        await current().deliver(instanceChannel("orders"), "not-json");

        expect(queue.addToQueue).toHaveBeenCalledWith(
            expect.anything(),
            expect.any(String),
            expect.objectContaining({ message: "not-json", retry: false }),
            undefined
        );
    });

    // B4: node-redis re-subscribes by itself; subscribing again must never duplicate executions
    it("B4: executes a message exactly once, even if the channel is subscribed twice", async () => {
        subscriber = new PostinoSubscriber(resolveOptions(QUEUES), logger);
        const handler = vi.fn();
        await subscriber.subscribe("orders", handler);
        await subscriber.subscribe("orders", handler);
        current().emit("ready"); // a reconnection must not trigger a manual re-subscribe

        await current().deliver(instanceChannel("orders"), message({}));

        expect(handler).toHaveBeenCalledTimes(1);
    });

    // B6: the handler is kept even when Redis is down, and subscribed once the connection heals
    it("B6: keeps the handler when the initial connection fails and subscribes it after healing", async () => {
        vi.useFakeTimers();
        vi.mocked(createClient).mockImplementationOnce((opts: any) => {
            const client = fakeCreateClient(opts);
            client.connect.mockRejectedValue(new Error("ECONNREFUSED"));
            return client as any;
        });
        subscriber = new PostinoSubscriber(resolveOptions(QUEUES), logger);
        const handler = vi.fn();

        await expect(subscriber.subscribe("orders", handler)).resolves.toBe(
            false
        );
        expect(subscriber.isSubscribed("orders")).toBe(true);

        await vi.advanceTimersByTimeAsync(PostinoSubscriber.HEALING_DELAY_MS);

        expect(clientsOf("subscriber")).toHaveLength(2);
        await current().deliver(
            instanceChannel("orders"),
            message({ ok: true })
        );
        expect(handler).toHaveBeenCalledWith({ ok: true });
    });

    // regression(H5d): self-healing after the client is terminated
    it("regression(H5d): replaces a terminated client after the healing delay and re-subscribes every channel", async () => {
        vi.useFakeTimers();
        subscriber = new PostinoSubscriber(resolveOptions(QUEUES), logger);
        const orders = vi.fn();
        const users = vi.fn();
        await subscriber.subscribe("orders", orders);
        await subscriber.subscribe("users", users);
        const dead = current();

        dead.terminate();
        await vi.advanceTimersByTimeAsync(
            PostinoSubscriber.HEALING_DELAY_MS - 1
        );
        expect(clientsOf("subscriber")).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(1);
        const healed = current();
        expect(healed).not.toBe(dead);
        expect(dead.destroy).toHaveBeenCalled();

        await healed.deliver(instanceChannel("orders"), message(1));
        await healed.deliver(instanceChannel("users"), message(2));
        expect(orders).toHaveBeenCalledTimes(1);
        expect(users).toHaveBeenCalledTimes(1);
    });

    it("backs off when healing keeps failing", async () => {
        vi.useFakeTimers();
        subscriber = new PostinoSubscriber(resolveOptions(QUEUES), logger);
        await subscriber.subscribe("orders", vi.fn());
        vi.mocked(createClient).mockImplementation((opts: any) => {
            const client = fakeCreateClient(opts);
            client.connect.mockRejectedValue(new Error("down"));
            return client as any;
        });

        current().terminate();
        await vi.advanceTimersByTimeAsync(PostinoSubscriber.HEALING_DELAY_MS); // attempt 1 fails
        expect(clientsOf("subscriber")).toHaveLength(2);

        await vi.advanceTimersByTimeAsync(
            PostinoSubscriber.HEALING_DELAY_MS * 2 - 1
        );
        expect(clientsOf("subscriber")).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(1); // attempt 2 after 10s
        expect(clientsOf("subscriber")).toHaveLength(3);
    });

    // B2: shutdown unsubscribes the instance channels; B3: no healing after an intentional shutdown
    it("B2/B3: shutdown unsubscribes the instance channels, closes, and never heals afterwards", async () => {
        vi.useFakeTimers();
        subscriber = new PostinoSubscriber(resolveOptions(QUEUES), logger);
        await subscriber.subscribe("orders", vi.fn());
        const client = current();

        await subscriber.onApplicationShutdown();
        client.terminate();
        await vi.advanceTimersByTimeAsync(
            PostinoSubscriber.HEALING_MAX_DELAY_MS * 2
        );

        expect(client.unsubscribe).toHaveBeenCalledWith([
            instanceChannel("orders")
        ]);
        expect(client.close).toHaveBeenCalled();
        expect(queue.onApplicationShutdown).toHaveBeenCalled();
        expect(clientsOf("subscriber")).toHaveLength(1);
        expect(vi.getTimerCount()).toBe(0);
    });

    it("B1: logs the subscription once, without undefined", async () => {
        subscriber = new PostinoSubscriber(resolveOptions(QUEUES), logger);
        await subscriber.subscribe("orders", vi.fn());

        expect(logger.log).toHaveBeenCalledWith("Subscribed to channel orders");
        expect(logger.log).not.toHaveBeenCalledWith(undefined);
    });
});
