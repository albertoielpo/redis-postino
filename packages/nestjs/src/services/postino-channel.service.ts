import {
    type PostinoPublishOptions,
    type PostinoPublishResult,
    toPublishOptions
} from "redis-postino";
import type { PostinoPublisherService } from "./postino-publisher.service.js";

export class PostinoChannel<T> {
    constructor(
        private readonly publisher: PostinoPublisherService,
        private readonly channel: string
    ) {}

    /**
     * Publish a message on the channel. Never throws.
     * @param options
     * - `retryable`: flags the message as safe to process again (the handler must be idempotent): the dead letter
     *   queue entry, and the error queue entry if the handler throws, are stored with `retry: true`. They are processed
     *   again only by the dequeuer, when it is enabled on that queue. See {@link PostinoPublishOptions.retryable}.
     * - `broadcast`: deliver to every live subscriber instance instead of one random instance.
     */
    public async publish(
        message: T,
        options?: PostinoPublishOptions
    ): Promise<PostinoPublishResult>;
    /** @deprecated use `publish(message, { retryable, broadcast })` */
    public async publish(
        message: T,
        retry?: boolean,
        broadcast?: boolean
    ): Promise<PostinoPublishResult>;
    public async publish(
        message: T,
        optionsOrRetry?: PostinoPublishOptions | boolean,
        broadcast?: boolean
    ): Promise<PostinoPublishResult> {
        return this.publisher.publish<T>(
            { payload: message, channel: this.channel },
            toPublishOptions(optionsOrRetry, broadcast)
        );
    }
}
