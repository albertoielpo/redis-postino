import { describe, expect, it } from "vitest";
import { DEFAULT_DEQUEUE_OPTIONS, DEFAULT_OPTIONS } from "../src/index.js";
import {
    buildReconnectStrategy,
    resolveOptions,
    toRedisClientOptions
} from "../src/utils/options.utils.js";
import { withQueues } from "./helpers/options.js";

describe("resolveOptions", () => {
    it("applies every default when only the queue flags are given", () => {
        expect(
            resolveOptions({
                deadLetterQueue: { enable: true },
                errorQueue: { enable: false }
            })
        ).toEqual({
            ...DEFAULT_OPTIONS,
            deadLetterQueue: {
                ...DEFAULT_OPTIONS.deadLetterQueue,
                enable: true
            },
            errorQueue: { ...DEFAULT_OPTIONS.errorQueue, enable: false },
            clientOptions: undefined
        });
    });

    it.each([
        ["no input", undefined],
        ["no queue options", {}],
        ["deadLetterQueue missing", { errorQueue: { enable: true } }],
        ["errorQueue missing", { deadLetterQueue: { enable: true } }],
        [
            "deadLetterQueue.enable missing",
            { deadLetterQueue: { name: "dlq" }, errorQueue: { enable: true } }
        ],
        [
            "errorQueue.enable missing",
            { deadLetterQueue: { enable: true }, errorQueue: { name: "eq" } }
        ],
        [
            "enable not a boolean",
            {
                deadLetterQueue: { enable: "true" },
                errorQueue: { enable: true }
            }
        ]
    ])("throws when the queue enable flag is not set: %s", (_, input) => {
        expect(() => resolveOptions(input as any)).toThrow(
            /'enable' is required/
        );
    });

    it("keeps the default reconnect options when only the host is overridden", () => {
        const options = resolveOptions(
            withQueues({ connection: { host: "redis.local" } })
        );

        expect(options.connection.host).toBe("redis.local");
        expect(options.connection.port).toBe(6379);
        expect(options.connection.reconnect).toEqual(
            DEFAULT_OPTIONS.connection.reconnect
        );
    });

    it("merges partial reconnect and queue options", () => {
        const options = resolveOptions({
            connection: { reconnect: { maxAttempts: 3 } },
            deadLetterQueue: { enable: true, name: "redis-comm-dlq" },
            errorQueue: { enable: false, ttlInSeconds: 60 },
            dispatchAndClose: true
        });

        expect(options.connection.reconnect).toEqual({
            maxAttempts: 3,
            delayMs: 1000
        });
        expect(options.deadLetterQueue).toEqual({
            ...DEFAULT_OPTIONS.deadLetterQueue,
            enable: true,
            name: "redis-comm-dlq"
        });
        expect(options.errorQueue).toEqual({
            ...DEFAULT_OPTIONS.errorQueue,
            enable: false,
            ttlInSeconds: 60
        });
        expect(options.dispatchAndClose).toBe(true);
    });

    it("omits dequeue when it is not configured", () => {
        const options = resolveOptions(withQueues());

        expect(options.deadLetterQueue).not.toHaveProperty("dequeue");
        expect(options.errorQueue).not.toHaveProperty("dequeue");
    });

    it("applies the dequeue defaults", () => {
        const exec = () => undefined;
        const options = resolveOptions({
            deadLetterQueue: { enable: true, dequeue: { enable: true } },
            errorQueue: {
                enable: true,
                dequeue: { enable: false, exec, maxAttempts: 2 }
            }
        });

        expect(options.deadLetterQueue.dequeue).toEqual({
            ...DEFAULT_DEQUEUE_OPTIONS,
            enable: true
        });
        expect(options.errorQueue.dequeue).toEqual({
            ...DEFAULT_DEQUEUE_OPTIONS,
            enable: false,
            exec,
            maxAttempts: 2
        });
    });

    it.each([
        ["enable missing", { exec: "auto" }, /'enable' is required/],
        [
            "exec invalid",
            { enable: true, exec: "manual" },
            /'exec' must be 'auto' or a function/
        ],
        [
            "intervalMs 0",
            { enable: true, intervalMs: 0 },
            /'intervalMs' must be an integer between 1 and 2147483647/
        ],
        [
            "intervalMs above the setTimeout limit",
            { enable: true, intervalMs: 3e9 },
            /'intervalMs' must be an integer between 1 and 2147483647/
        ],
        [
            "batchSize not an integer",
            { enable: true, batchSize: 1.5 },
            /'batchSize' must be an integer between 1/
        ],
        [
            "maxAttempts negative",
            { enable: true, maxAttempts: -1 },
            /'maxAttempts' must be an integer between 1/
        ],
        [
            "execTimeoutMs negative",
            { enable: true, execTimeoutMs: -1 },
            /'execTimeoutMs' must be an integer between 0 and 2147483647/
        ],
        [
            "execTimeoutMs above the setTimeout limit",
            { enable: true, execTimeoutMs: 2147483648 },
            /'execTimeoutMs' must be an integer between 0/
        ]
    ])("throws on invalid dequeue options: %s", (_, dequeue, error) => {
        expect(() =>
            resolveOptions({
                deadLetterQueue: { enable: true, dequeue: dequeue as any },
                errorQueue: { enable: true }
            })
        ).toThrow(error);
    });

    it("accepts the boundaries: intervalMs 2147483647, execTimeoutMs 0 (disabled)", () => {
        const options = resolveOptions({
            deadLetterQueue: {
                enable: true,
                dequeue: {
                    enable: true,
                    intervalMs: 2147483647,
                    execTimeoutMs: 0
                }
            },
            errorQueue: { enable: true }
        });

        expect(options.deadLetterQueue.dequeue).toMatchObject({
            intervalMs: 2147483647,
            execTimeoutMs: 0
        });
    });

    it("throws when the dequeuer is enabled on a disabled queue", () => {
        expect(() =>
            resolveOptions({
                deadLetterQueue: { enable: true },
                errorQueue: { enable: false, dequeue: { enable: true } }
            })
        ).toThrow(
            /errorQueue.dequeue options: the dequeuer requires the queue to be enabled/
        );
    });

    it("does not mutate the defaults", () => {
        resolveOptions(
            withQueues({ connection: { host: "x", reconnect: { delayMs: 1 } } })
        );

        expect(DEFAULT_OPTIONS.connection.host).toBe("localhost");
        expect(DEFAULT_OPTIONS.connection.reconnect.delayMs).toBe(1000);
    });
});

describe("buildReconnectStrategy", () => {
    // regression(H5e): bounded retries with linear backoff (10 attempts x 1s)
    it("regression(H5e): linear backoff, gives up after maxAttempts", () => {
        const strategy = buildReconnectStrategy({
            maxAttempts: 10,
            delayMs: 1000
        });

        expect(strategy(0)).toBe(1000);
        expect(strategy(2)).toBe(3000);
        expect(strategy(9)).toBe(10000);
        expect(strategy(10)).toBe(false);
    });
});

describe("toRedisClientOptions", () => {
    it("maps the connection options to node-redis options", () => {
        const options = toRedisClientOptions(
            resolveOptions(
                withQueues({
                    connection: {
                        host: "h",
                        port: 1234,
                        username: "u",
                        password: "p",
                        db: 2
                    }
                })
            ),
            "postino:publisher:id"
        );

        expect(options).toMatchObject({
            username: "u",
            password: "p",
            database: 2,
            name: "postino:publisher:id",
            commandOptions: { timeout: 3000 },
            socket: {
                host: "h",
                port: 1234,
                connectTimeout: 5000,
                keepAlive: true,
                keepAliveInitialDelay: 5000
            }
        });
        expect(typeof (options.socket as any).reconnectStrategy).toBe(
            "function"
        );
        expect((options.socket as any).tls).toBeUndefined();
    });

    it("disables keep-alive and command timeout when set to 0", () => {
        const options = toRedisClientOptions(
            resolveOptions(
                withQueues({ connection: { keepAlive: 0, commandTimeout: 0 } })
            )
        );

        expect((options.socket as any).keepAlive).toBe(false);
        expect((options.socket as any).keepAliveInitialDelay).toBeUndefined();
        expect(options.commandOptions).toBeUndefined();
    });

    it("enables TLS with defaults or with custom TLS options", () => {
        expect(
            (
                toRedisClientOptions(
                    resolveOptions(withQueues({ connection: { tls: true } }))
                ).socket as any
            ).tls
        ).toBe(true);

        const socket = toRedisClientOptions(
            resolveOptions(
                withQueues({
                    connection: { tls: { servername: "redis.example.com" } }
                })
            )
        ).socket as any;
        expect(socket.tls).toBe(true);
        expect(socket.servername).toBe("redis.example.com");
    });

    it("merges clientOptions last, socket included", () => {
        const options = toRedisClientOptions(
            resolveOptions(
                withQueues({
                    connection: { host: "h" },
                    clientOptions: {
                        password: "override",
                        RESP: 2,
                        socket: { connectTimeout: 42 }
                    }
                })
            )
        );

        expect(options.password).toBe("override");
        expect(options.RESP).toBe(2);
        expect((options.socket as any).connectTimeout).toBe(42);
        expect((options.socket as any).host).toBe("h");
    });
});
