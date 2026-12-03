import { Module } from "@nestjs/common";
import { PostinoModule } from "nestjs-redis-postino";
import { OrdersModule } from "./orders/orders.module.js";

@Module({
    imports: [
        // registered once: the module is global
        PostinoModule.forRoot({
            connection: {
                host: process.env.REDIS_HOST ?? "localhost",
                port: Number(process.env.REDIS_PORT ?? 6379)
            },
            // re-publish the retryable undelivered orders on their channel
            deadLetterQueue: {
                enable: true,
                name: "examples-nest-dlq",
                ttlInSeconds: 3600,
                dequeue: {
                    enable: true,
                    intervalMs: 5000
                }
            },
            // re-run the @PostinoSubscribe handler for the retryable orders whose handler threw
            errorQueue: {
                enable: true,
                name: "examples-nest-eq",
                ttlInSeconds: 3600,
                dequeue: {
                    enable: true,
                    exec: "auto",
                    intervalMs: 5000,
                    maxAttempts: 3
                }
            }
        }),
        OrdersModule
    ]
})
export class AppModule {}
