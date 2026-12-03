import { Module } from "@nestjs/common";
import { PostinoModule } from "nestjs-redis-postino";
import { OrdersService } from "./orders.service.js";
import { OrdersSubscriber } from "./orders.subscriber.js";

@Module({
    // every channel this module publishes on is registered, then injected with @InjectPostinoChannel()
    imports: [PostinoModule.registerChannel("ex-nest-orders")],
    providers: [OrdersService, OrdersSubscriber]
})
export class OrdersModule {}
