import "reflect-metadata";
import { Injectable, Module } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { createClient } from "redis";
import {
    PostinoDequeuerFactory,
    PostinoPublisherFactory,
    PostinoSubscriberFactory
} from "redis-postino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    InjectPostinoChannel,
    PostinoChannel,
    PostinoDequeuerService,
    PostinoModule,
    PostinoSubscribe,
    PostinoSubscriberHost
} from "../src/index.js";
import {
    clientsOf,
    fakeCreateClient,
    fakeStore,
    resetFakeClients
} from "./helpers/fake-redis.js";

vi.mock("redis", () => ({ createClient: vi.fn() }));

interface Order {
    id: number;
}

const received: Order[] = [];
/** Number of next deliveries the handler must fail. */
let failures = 0;

@Injectable()
@PostinoSubscriberHost()
class OrderSubscriber {
    @PostinoSubscribe("orders")
    public async onOrder(order: Order) {
        if (failures > 0) {
            failures -= 1;
            throw new Error("handler failed");
        }

        received.push(order);
    }
}

@Injectable()
class OrderPublisher {
    constructor(
        @InjectPostinoChannel("orders")
        private readonly channel: PostinoChannel<Order>
    ) {}

    public send(order: Order, retryable = false) {
        return this.channel.publish(order, { retryable });
    }
}

@Module({
    imports: [PostinoModule.registerChannel("orders")],
    providers: [OrderPublisher, OrderSubscriber]
})
class OrdersModule {}

describe("PostinoModule (e2e, fake Redis)", () => {
    beforeEach(() => {
        resetFakeClients();
        received.length = 0;
        failures = 0;
        PostinoPublisherFactory.reset();
        PostinoSubscriberFactory.reset();
        PostinoDequeuerFactory.reset();

        // route PUBLISH from the publisher client to the subscriber client, like a real Redis would
        vi.mocked(createClient).mockImplementation((opts: any) => {
            const client = fakeCreateClient(opts);
            client.pubSubChannels.mockImplementation(
                async (pattern?: string) => {
                    const prefix = pattern?.replace("*", "") ?? "";
                    return clientsOf("subscriber").flatMap((subscriber) =>
                        [...subscriber.subscriptions.keys()].filter((channel) =>
                            channel.startsWith(prefix)
                        )
                    );
                }
            );
            client.publish.mockImplementation(
                async (channel: string, message: string) => {
                    const targets = clientsOf("subscriber").filter(
                        (subscriber) => subscriber.subscriptions.has(channel)
                    );
                    await Promise.all(
                        targets.map((subscriber) =>
                            subscriber.deliver(channel, message)
                        )
                    );
                    return targets.length;
                }
            );
            return client as any;
        });
    });

    afterEach(() => {
        PostinoPublisherFactory.reset();
        PostinoSubscriberFactory.reset();
        PostinoDequeuerFactory.reset();
    });

    it("delivers a message published through an injected channel to a @PostinoSubscribe handler", async () => {
        const moduleRef = await Test.createTestingModule({
            imports: [
                PostinoModule.forRootAsync({
                    useFactory: async () => ({
                        connection: { host: "redis.test" },
                        deadLetterQueue: { enable: true },
                        errorQueue: { enable: true }
                    })
                }),
                OrdersModule
            ]
        }).compile();
        const app = await moduleRef.init();

        const result = await app.get(OrderPublisher).send({ id: 42 });

        expect(result).toEqual({ success: true });
        expect(received).toEqual([{ id: 42 }]);
        expect(clientsOf("subscriber")[0].options.socket.host).toBe(
            "redis.test"
        );

        await app.close();
        expect(clientsOf("subscriber")[0].close).toHaveBeenCalled();
        expect(clientsOf("publisher")[0].close).toHaveBeenCalled();
    });

    it("returns a failure when nobody is subscribed", async () => {
        const moduleRef = await Test.createTestingModule({
            imports: [
                PostinoModule.forRoot({
                    deadLetterQueue: { enable: true },
                    errorQueue: { enable: false }
                }),
                PostinoModule.registerChannel("orders")
            ],
            providers: [OrderPublisher]
        }).compile();
        const app = await moduleRef.init();

        const result = await app.get(OrderPublisher).send({ id: 1 });

        expect(result.success).toBe(false);
        expect(result.error).toMatch(
            /No active subscribers for channel: orders/
        );
        await app.close();
    });

    it("dequeuer: re-runs a failed retryable message from the error queue (exec auto)", async () => {
        const moduleRef = await Test.createTestingModule({
            imports: [
                PostinoModule.forRoot({
                    deadLetterQueue: { enable: true },
                    errorQueue: { enable: true, dequeue: { enable: true } }
                }),
                OrdersModule
            ]
        }).compile();
        const app = await moduleRef.init();
        failures = 1;

        await app.get(OrderPublisher).send({ id: 7 }, true);
        expect(received).toEqual([]);
        expect(fakeStore.lists.get("postino-eq")).toHaveLength(1);

        const result = await app
            .get(PostinoDequeuerService)
            .drain("errorQueue");

        expect(result.succeeded).toBe(1);
        expect(received).toEqual([{ id: 7 }]);
        expect(fakeStore.lists.get("postino-eq")).toEqual([]);
        await app.close();
    });

    it("dequeuer: re-publishes a retryable message from the dead letter queue once a subscriber is up (exec auto)", async () => {
        const publisherApp = await (
            await Test.createTestingModule({
                imports: [
                    PostinoModule.forRoot({
                        deadLetterQueue: {
                            enable: true,
                            dequeue: { enable: true }
                        },
                        errorQueue: { enable: false }
                    }),
                    PostinoModule.registerChannel("orders")
                ],
                providers: [OrderPublisher]
            }).compile()
        ).init();

        expect(
            (await publisherApp.get(OrderPublisher).send({ id: 9 }, true))
                .success
        ).toBe(false);
        expect(fakeStore.lists.get("postino-dlq")).toHaveLength(1);

        // a subscriber instance comes up
        const subscriberClient = fakeCreateClient({
            name: "postino:subscriber:other"
        });
        subscriberClient.subscriptions.set(
            "orders:other",
            new Set([
                (message: string) => received.push(JSON.parse(message).data)
            ])
        );

        const result = await publisherApp
            .get(PostinoDequeuerService)
            .drain("deadLetterQueue");

        expect(result.succeeded).toBe(1);
        expect(received).toEqual([{ id: 9 }]);
        expect(fakeStore.lists.get("postino-dlq")).toEqual([]);
        await publisherApp.close();
    });
});
