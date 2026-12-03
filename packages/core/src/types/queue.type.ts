import type { PostinoLogger } from "./logger.type.js";

/** The two queues handled by Postino. */
export type PostinoQueueName = "deadLetterQueue" | "errorQueue";

/** Dead letter queue entry: an undelivered unicast message. */
export interface PostinoDeadLetterEntry<T = unknown> {
    /** The channel the message was published on. */
    channel: string;
    /** The payload. */
    message: T;
    /** The `retryable` option of `publish()`. Set to `false` when the dequeuer gives up (`maxAttempts` reached). */
    retry: boolean;
    /** Number of dequeuer attempts already made. Absent on the first write (read as `0`). */
    attempts?: number;
    /** Epoch ms before which no dequeuer instance retries the entry. Set on re-queue (`now + intervalMs`). */
    nextAttemptAt?: number;
}

/** Error queue entry: a message whose subscriber handler threw. */
export interface PostinoErrorQueueEntry {
    /** The instance channel, `<channel>:<instanceId>`. */
    subscribeChannel: string;
    /** The logical channel (`null` if it could not be extracted). Absent on entries written by older versions. */
    channel?: string | null;
    /** The raw message received (`{"id":...,"data":...}`). */
    message: string | null;
    error: { name?: string; message: string; stack?: string };
    /** The `retryable` option of `publish()`, carried on the wire. Absent on entries written by older versions (read as `false`). */
    retry?: boolean;
    /** Number of dequeuer attempts already made. Absent on the first write (read as `0`). */
    attempts?: number;
    /** Epoch ms before which no dequeuer instance retries the entry. Set on re-queue (`now + intervalMs`). */
    nextAttemptAt?: number;
}

/** Context passed to a custom dequeue function. */
export interface PostinoDequeueContext {
    queue: PostinoQueueName;
    /** The Redis key of the entry. */
    key: string;
    /**
     * The id the message was published with. For the DLQ it is the id part of `key`; an error queue entry has an
     * id of its own in `key`. Falls back to the id part of `key` when the error queue message carries no id.
     */
    messageId: string;
    /** 1-based number of this attempt. */
    attempt: number;
    maxAttempts: number;
    logger: PostinoLogger;
}

/**
 * Custom processing of a retryable entry.
 * Returning (or resolving) means success: the entry is deleted.
 * Throwing (or rejecting) means failure: the entry is re-queued until `maxAttempts` is reached.
 */
export type PostinoDequeueFunction<E> = (
    entry: E,
    context: PostinoDequeueContext
) => void | Promise<void>;

/**
 * - `'auto'`: dead letter queue: re-publish the message on its channel;
 *   error queue: re-run the handler registered on this instance for the channel.
 * - a function: custom processing, see {@link PostinoDequeueFunction}.
 */
export type PostinoDequeueExec<E> = "auto" | PostinoDequeueFunction<E>;

export interface PostinoDequeueOption<E = any> {
    /** Run the dequeuer on this queue. Requires the queue itself to be enabled. */
    enable: boolean;
    exec: PostinoDequeueExec<E>;
    /** Delay in milliseconds between the end of a run and the start of the next one. */
    intervalMs: number;
    /** Number of list references read per Redis call (`LRANGE` page size). */
    batchSize: number;
    /** Attempts before giving up: the entry is then kept with `retry: false` until its TTL. */
    maxAttempts: number;
    /**
     * Maximum time in milliseconds an `exec` may take: after it the attempt counts as failed. `0` disables it.
     * The timed-out execution is not cancelled (JavaScript cannot): it keeps running in the background.
     */
    execTimeoutMs: number;
}

/** Dequeue options accepted as input: `enable` is required, the rest has defaults. */
export type PostinoDequeueOptionInput<E = any> = Partial<
    Omit<PostinoDequeueOption<E>, "enable">
> &
    Pick<PostinoDequeueOption<E>, "enable">;

/** Result of one dequeuer run on a queue. */
export interface PostinoDrainResult {
    /** Retryable entries processed successfully (and deleted). */
    succeeded: number;
    /** Retryable entries that failed and were re-queued. */
    requeued: number;
    /** Retryable entries that failed for the last time (kept with `retry: false`). */
    exhausted: number;
    /** References removed from the list: non-retryable, expired or unreadable entries. */
    removed: number;
    /** Entries left in the list: claimed by another instance, or (error queue) no local handler for the channel. */
    skipped: number;
}

export const DEFAULT_DEQUEUE_OPTIONS: Omit<PostinoDequeueOption, "enable"> = {
    exec: "auto",
    intervalMs: 60000,
    batchSize: 100,
    maxAttempts: 5,
    execTimeoutMs: 30000
};
