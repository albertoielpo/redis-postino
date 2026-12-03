import {
    Injectable,
    Logger,
    type OnApplicationBootstrap,
    type OnApplicationShutdown
} from "@nestjs/common";
import { InjectPostinoChannel, PostinoChannel } from "nestjs-redis-postino";
import type { OrderCreated } from "./order.type.js";

/** Publishes an order every second. Every order is retryable (its handler is idempotent). */
@Injectable()
export class OrdersService
    implements OnApplicationBootstrap, OnApplicationShutdown
{
    private readonly logger = new Logger(OrdersService.name);
    private timer?: NodeJS.Timeout;
    private stopping = false;
    private sequence = 0;

    constructor(
        @InjectPostinoChannel("ex-nest-orders")
        private readonly orders: PostinoChannel<OrderCreated>
    ) {}

    public onApplicationBootstrap() {
        this.schedule();
    }

    public onApplicationShutdown() {
        this.stopping = true;
        clearTimeout(this.timer);
    }

    public async create(order: OrderCreated) {
        // retryable: an undelivered order (DLQ) is re-published, a failed handler (error queue) is re-run by the dequeuer
        const { success, error } = await this.orders.publish(order, {
            retryable: true
        });
        this.logger.log(
            `published ${order.orderId}: ${success ? "delivered" : `not delivered (${error})`}`
        );
    }

    // a chained setTimeout: the next publish is scheduled only after the previous one completed
    private schedule() {
        this.timer = setTimeout(async () => {
            this.sequence += 1;
            const orderId = `${process.pid}-${this.sequence}`;
            await this.create({
                orderId,
                amount: this.sequence * 10,
                createdAt: Date.now()
            });
            if (!this.stopping) this.schedule();
        }, 1000);
    }
}
