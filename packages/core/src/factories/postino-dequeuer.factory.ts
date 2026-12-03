import { PostinoDequeuer } from "../service-providers/postino-dequeuer.service-provider.js";
import type { PostinoLoggerInput } from "../types/logger.type.js";
import type { PostinoOptionsInput } from "../types/options.type.js";
import { mapLogger } from "../utils/map-logger.utils.js";
import { resolveOptions } from "../utils/options.utils.js";
import { PostinoPublisherFactory } from "./postino-publisher.factory.js";
import { PostinoQueueFactory } from "./postino-queue.factory.js";
import { PostinoSubscriberFactory } from "./postino-subscriber.factory.js";

/**
 * Process-wide singleton: options passed to later calls are ignored.
 * Uses the publisher singleton when `deadLetterQueue.dequeue.exec` is `'auto'` and the subscriber singleton
 * when `errorQueue.dequeue.exec` is `'auto'` (they are created if they do not exist yet).
 * The dequeuer is not started: call `start()`.
 */
export class PostinoDequeuerFactory {
    private static instance?: PostinoDequeuer;

    public static getInstance(
        options: PostinoOptionsInput,
        logger: PostinoLoggerInput
    ) {
        if (this.instance) {
            return this.instance;
        }

        const resolved = resolveOptions(options);
        const mappedLogger = mapLogger(logger);
        const needs = (queue: "deadLetterQueue" | "errorQueue") =>
            !!resolved[queue].dequeue?.enable &&
            resolved[queue].dequeue?.exec === "auto";

        this.instance = new PostinoDequeuer(resolved, mappedLogger, {
            queue: PostinoQueueFactory.getInstance(resolved, mappedLogger),
            publisher: needs("deadLetterQueue")
                ? PostinoPublisherFactory.getInstance(options, logger)
                : undefined,
            subscriber: needs("errorQueue")
                ? PostinoSubscriberFactory.getInstance(options, logger)
                : undefined
        });
        return this.instance;
    }

    /** @internal Drops the singleton (tests only). Does not stop it nor close connections. */
    public static reset() {
        this.instance = undefined;
    }
}
