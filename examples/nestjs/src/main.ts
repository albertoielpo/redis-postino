/**
 * NestJS example: a worker service (no HTTP server) that publishes and handles orders.
 *
 *   npm run build -w examples/nestjs && npm start -w examples/nestjs
 *
 * Start it in two terminals to see the orders load-balanced between the two instances.
 */
import { NestFactory } from "@nestjs/core";
import "reflect-metadata";
import { AppModule } from "./app.module.js";

const app = await NestFactory.createApplicationContext(AppModule, {
    // the library logs every message at debug level: VERBOSE=1 shows it
    logger: process.env.VERBOSE
        ? ["log", "warn", "error", "debug", "verbose"]
        : ["log", "warn", "error"]
});
// Ctrl+C / SIGTERM run onApplicationShutdown: the publisher timer, the dequeuer and the Postino connections stop
app.enableShutdownHooks();
