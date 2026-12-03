import { Injectable, Logger } from "@nestjs/common";
import { PostinoSubscribe, PostinoSubscriberHost } from "nestjs-redis-postino";
import type { OrderCreated } from "./order.type.js";

@Injectable()
@PostinoSubscriberHost()
export class OrdersSubscriber {
    private readonly logger = new Logger(OrdersSubscriber.name);

    @PostinoSubscribe("ex-nest-orders")
    public async onOrderCreated(order: OrderCreated) {
        // simulate a transient failure: the payment gateway rejects every 5th order during its first 3 seconds.
        // The error goes to the error queue and, since those orders are published as retryable,
        // the dequeuer ('auto') runs this handler again later, on whichever instance claims the entry.
        if (order.amount % 50 === 0 && Date.now() - order.createdAt < 3000) {
            throw new Error(`payment gateway timeout for ${order.orderId}`);
        }
        this.logger.log(
            `handled ${order.orderId} (amount ${order.amount}) on pid ${process.pid}, ${Date.now() - order.createdAt} ms after it was created`
        );
    }
}
