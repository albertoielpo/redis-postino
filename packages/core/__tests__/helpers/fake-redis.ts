import { EventEmitter } from "node:events";
import { type Mock, vi } from "vitest";
import type { PostinoLogger } from "../../src/index.js";

type Listener = (message: string, channel: string) => unknown;

/** In-memory keyspace shared by every fake client (strings and lists only, TTLs ignored). */
export const fakeStore = {
    strings: new Map<string, string>(),
    lists: new Map<string, string[]>()
};

export function resetFakeStore() {
    fakeStore.strings.clear();
    fakeStore.lists.clear();
}

function pushToList(name: string, value: string) {
    const list = fakeStore.lists.get(name) ?? [];
    list.push(value);
    fakeStore.lists.set(name, list);
}

/** Minimal in-memory stand-in for a node-redis client. */
export class FakeRedisClient extends EventEmitter {
    public isOpen = false;
    public isReady = false;
    public readonly subscriptions = new Map<string, Set<Listener>>();
    public readonly multiCalls: unknown[][] = [];

    constructor(public readonly options: any = {}) {
        super();
    }

    public connect = vi.fn(async () => {
        this.isOpen = true;
        this.isReady = true;
        this.emit("ready");
        return this;
    });

    public close = vi.fn(async () => {
        this.isOpen = false;
        this.isReady = false;
        this.emit("end");
    });

    public destroy = vi.fn(() => {
        this.isOpen = false;
        this.isReady = false;
    });

    public subscribe = vi.fn(async (channel: string, listener: Listener) => {
        const set = this.subscriptions.get(channel) ?? new Set<Listener>();
        set.add(listener);
        this.subscriptions.set(channel, set);
    });

    public unsubscribe = vi.fn(async (channels?: string | string[]) => {
        [channels ?? []]
            .flat()
            .forEach((channel) => this.subscriptions.delete(channel));
    });

    public publish = vi.fn(async (_channel: string, _message: string) => 1);

    public pubSubChannels = vi.fn(
        async (_pattern?: string): Promise<string[]> => []
    );

    public multi = vi.fn(() => {
        const chain: Record<string, any> = {};
        const apply: Record<string, (...args: any[]) => void> = {
            setEx: (key: string, _ttl: number, value: string) =>
                fakeStore.strings.set(key, value),
            rPush: (name: string, value: string) => pushToList(name, value),
            expire: () => undefined
        };
        Object.entries(apply).forEach(([method, run]) => {
            chain[method] = vi.fn((...args: unknown[]) => {
                this.multiCalls.push([method, ...args]);
                run(...args);
                return chain;
            });
        });
        chain.exec = vi.fn(async () => []);
        return chain;
    });

    public lLen = vi.fn(
        async (name: string) => (fakeStore.lists.get(name) ?? []).length
    );

    public rPush = vi.fn(async (name: string, value: string) => {
        pushToList(name, value);
        return (fakeStore.lists.get(name) ?? []).length;
    });

    public lRange = vi.fn(async (name: string, start: number, stop: number) =>
        (fakeStore.lists.get(name) ?? []).slice(start, stop + 1)
    );

    public lRem = vi.fn(async (name: string, _count: number, value: string) => {
        const list = fakeStore.lists.get(name) ?? [];
        const index = list.indexOf(value);
        if (index === -1) {
            return 0;
        }

        list.splice(index, 1);
        return 1;
    });

    public get = vi.fn(
        async (key: string) => fakeStore.strings.get(key) ?? null
    );

    public set = vi.fn(
        async (
            key: string,
            value: string,
            options?: { condition?: string }
        ) => {
            if (options?.condition === "XX" && !fakeStore.strings.has(key)) {
                return null;
            }

            fakeStore.strings.set(key, value);
            return "OK";
        }
    );

    public del = vi.fn(async (key: string) =>
        fakeStore.strings.delete(key) ? 1 : 0
    );

    /** Simulates a message received from Redis on `channel`. */
    public async deliver(channel: string, message: string) {
        await Promise.all(
            [...(this.subscriptions.get(channel) ?? [])].map((listener) =>
                listener(message, channel)
            )
        );
    }

    /** Simulates node-redis giving up reconnecting. */
    public terminate() {
        this.isOpen = false;
        this.isReady = false;
        this.emit("terminated", new Error("reconnect strategy exhausted"));
    }

    public get role(): string | undefined {
        return this.options?.name?.split(":")[1];
    }
}

export const createdClients: FakeRedisClient[] = [];

export function clientsOf(role: "subscriber" | "publisher" | "queueManager") {
    return createdClients.filter((client) => client.role === role);
}

export function fakeCreateClient(options: unknown) {
    const client = new FakeRedisClient(options);
    createdClients.push(client);
    return client;
}

export function resetFakeClients() {
    createdClients.length = 0;
    resetFakeStore();
}

export type MockLogger = { [K in keyof PostinoLogger]: Mock<PostinoLogger[K]> };

export function createMockLogger(): MockLogger {
    return {
        log: vi.fn(),
        error: vi.fn(),
        warn: vi.fn(),
        debug: vi.fn(),
        verbose: vi.fn()
    };
}

/** Lets pending promise callbacks run. */
export const flush = () => new Promise((resolve) => setImmediate(resolve));

export interface FakeClusterNode {
    address: string;
    client: FakeRedisClient;
}

/**
 * Minimal in-memory stand-in for a node-redis cluster client.
 * Every node owns a FakeRedisClient (returned by `nodeClient`); pub/sub happens on `pubSubClient`.
 */
export class FakeRedisCluster extends FakeRedisClient {
    public masters: FakeClusterNode[] = [];
    public replicas: FakeClusterNode[] = [];
    public pubSubNode?: {
        address: string;
        client: FakeRedisClient;
        connectPromise?: Promise<unknown>;
    };

    constructor(options: any = {}, masters = 3, replicas = 0) {
        super(options);
        this.masters = Array.from({ length: masters }, (_, i) => ({
            address: `m${i}:7000`,
            client: new FakeRedisClient()
        }));
        this.replicas = Array.from({ length: replicas }, (_, i) => ({
            address: `r${i}:7000`,
            client: new FakeRedisClient()
        }));
    }

    public nodeClient = vi.fn(async (node: FakeClusterNode) => node.client);

    public override subscribe = vi.fn(
        async (channel: string | string[], listener: Listener) => {
            if (!this.pubSubNode) {
                const node = this.masters[0];
                this.pubSubNode = {
                    address: node.address,
                    client: new FakeRedisClient()
                };
                this.pubSubNode.client.isOpen = true;
            }
            [channel].flat().forEach((ch) => {
                const set = this.subscriptions.get(ch) ?? new Set<Listener>();
                set.add(listener);
                this.subscriptions.set(ch, set);
            });
        }
    );

    public override get role(): string | undefined {
        return this.options?.defaults?.name?.split(":")[1];
    }
}

export const createdClusters: FakeRedisCluster[] = [];

export function fakeCreateCluster(options: unknown) {
    const cluster = new FakeRedisCluster(options);
    createdClusters.push(cluster);
    return cluster;
}

export function resetFakeClusters() {
    createdClusters.length = 0;
}
