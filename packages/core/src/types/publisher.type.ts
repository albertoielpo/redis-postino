export interface PostinoPublishDto<T> {
    channel: string;
    payload: T;
}

/** Wire format of every message published on Redis. */
export interface PostinoMessage<T> {
    id: string; // unique id (crypto.randomUUID)
    data: T;
    /** Present (and `true`) only for retryable unicast messages: copied into the error queue entry if the handler fails. */
    retryable?: true;
}

export interface PostinoPublishResult {
    success: boolean;
    error?: string;
}

export interface PostinoPublishOptions {
    /**
     * Flags the message as safe to process again (the handler must be idempotent). Ignored when `broadcast` is true.
     * - If it cannot be delivered, it is stored in the dead letter queue as `{ channel, message, retry: true }`.
     * - It is also sent on the wire (`{ id, data, retryable: true }`): if the subscriber handler throws,
     *   the error queue entry is stored with `retry: true`.
     *
     * Retryable entries are processed automatically only when the dequeuer is enabled on that queue
     * (`deadLetterQueue.dequeue` / `errorQueue.dequeue`) and running (see `PostinoDequeuer`).
     * Otherwise nothing is retried: the entries expire after the queue TTL.
     * @default false
     */
    retryable?: boolean;
    /**
     * Deliver to every live subscriber instance instead of one random instance.
     * @default false
     */
    broadcast?: boolean;
}
