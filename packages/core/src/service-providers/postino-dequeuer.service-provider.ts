/* eslint-disable no-await-in-loop */
import type { PostinoLogger } from "../types/logger.type.js";
import type {
    PostinoOptions,
    PostinoQueueOption
} from "../types/options.type.js";
import type { PostinoMessage } from "../types/publisher.type.js";
import type {
    PostinoDeadLetterEntry,
    PostinoDequeueContext,
    PostinoDequeueOption,
    PostinoDrainResult,
    PostinoErrorQueueEntry,
    PostinoQueueName
} from "../types/queue.type.js";
import { extractChannelName } from "../utils/channel.utils.js";
import { runWithTimeout } from "../utils/timeout.utils.js";
import type { PostinoPublisher } from "./postino-publisher.service-provider.js";
import type { PostinoQueue } from "./postino-queue.service-provider.js";
import type { PostinoSubscriber } from "./postino-subscriber.service-provider.js";

type QueueEntry = PostinoDeadLetterEntry | PostinoErrorQueueEntry;

/**
 * What happened to one list reference.
 * - `kept`: still in the list, at the same position;
 * - `lost`: no longer at this position (claimed by another instance, or pushed back to the tail), not processed here.
 */
type KeyOutcome =
    "succeeded" | "requeued" | "exhausted" | "removed" | "kept" | "lost";

export interface PostinoDequeuerDependencies {
    queue: PostinoQueue;
    /** Required when `deadLetterQueue.dequeue.exec` is `'auto'`. */
    publisher?: PostinoPublisher;
    /** Required when `errorQueue.dequeue.exec` is `'auto'`. */
    subscriber?: PostinoSubscriber<any>;
}

const QUEUES: PostinoQueueName[] = ["deadLetterQueue", "errorQueue"];

function describeExec(dequeue: PostinoDequeueOption) {
    return dequeue.exec === "auto" ? "auto" : "custom function";
}

/** `false` while `nextAttemptAt` is in the future. */
function isDue(entry: QueueEntry) {
    return (
        typeof entry.nextAttemptAt !== "number" ||
        entry.nextAttemptAt <= Date.now()
    );
}

/**
 * The id the message was published with: the DLQ key already uses it, an error queue entry
 * has its own id in the key and carries the original one in its raw message. Falls back to the key id.
 */
function originalMessageId(
    queue: PostinoQueueName,
    entry: QueueEntry,
    keyId: string
) {
    if (queue === "errorQueue") {
        const { message } = entry as PostinoErrorQueueEntry;
        try {
            const id = (
                JSON.parse(message ?? "null") as PostinoMessage<unknown> | null
            )?.id;
            if (typeof id === "string" && id) {
                return id;
            }
        } catch {
            // unparsable message: use the key id
        }
    }
    return keyId;
}

/** A parsed entry flagged `retry: true`. */
function isRetryable(entry: unknown): entry is QueueEntry {
    return (
        !!entry &&
        typeof entry === "object" &&
        (entry as QueueEntry).retry === true
    );
}

const sleep = (ms: number) =>
    new Promise((resolve) => {
        setTimeout(resolve, ms);
    });

function emptyResult(): PostinoDrainResult {
    return { succeeded: 0, requeued: 0, exhausted: 0, removed: 0, skipped: 0 };
}

/**
 * Processes the retryable entries of the dead letter queue and of the error queue.
 *
 * - `start()` schedules a run on every queue whose `dequeue.enable` is true. Runs are chained with `setTimeout`:
 *   the next run starts `intervalMs` after the previous one ended, so two runs never overlap.
 * - `drain(queue)` runs once on demand (e.g. from your own scheduler).
 *
 * Every instance can run it: an entry is claimed with `LREM` before being processed, so only one instance processes it.
 * References of non-retryable, expired or unreadable entries are removed from the list (the entry keys expire on their own).
 * Never throws.
 */
export class PostinoDequeuer {
    public static readonly SHUTDOWN_TIMEOUT_MS = 10000;
    /** Tries of a Redis write made after a claim (re-queue, give up, delete) before the entry is reported as orphaned. */
    public static readonly WRITE_TRIES = 3;
    /** Delay before the n-th retry of a write: `n * WRITE_RETRY_DELAY_MS`. */
    public static readonly WRITE_RETRY_DELAY_MS = 200;

    private readonly queue: PostinoQueue;
    private readonly publisher?: PostinoPublisher;
    private readonly subscriber?: PostinoSubscriber<any>;
    private readonly timers = new Map<PostinoQueueName, NodeJS.Timeout>();
    private readonly running = new Map<
        PostinoQueueName,
        Promise<PostinoDrainResult>
    >();
    private started = false;
    private stopped = false;

    constructor(
        private readonly options: PostinoOptions,
        private readonly logger: PostinoLogger,
        dependencies: PostinoDequeuerDependencies
    ) {
        this.queue = dependencies.queue;
        this.publisher = dependencies.publisher;
        this.subscriber = dependencies.subscriber;

        if (
            options.deadLetterQueue.dequeue?.enable &&
            options.deadLetterQueue.dequeue.exec === "auto" &&
            !this.publisher
        ) {
            throw new Error(
                `deadLetterQueue.dequeue.exec 'auto' requires a publisher`
            );
        }

        if (
            options.errorQueue.dequeue?.enable &&
            options.errorQueue.dequeue.exec === "auto" &&
            !this.subscriber
        ) {
            throw new Error(
                `errorQueue.dequeue.exec 'auto' requires a subscriber`
            );
        }
    }

    /** `true` when at least one queue has `dequeue.enable`. */
    public get enabled() {
        return QUEUES.some((queue) => this.options[queue].dequeue?.enable);
    }

    /** Schedules the runs of every queue with `dequeue.enable`. Idempotent. The first run starts after `intervalMs`. */
    public start() {
        if (this.started || this.stopped) {
            return;
        }

        this.started = true;
        QUEUES.forEach((queue) => {
            const { dequeue } = this.options[queue];
            if (!dequeue?.enable) {
                return;
            }

            this.logger.log(
                `Dequeuer started on ${this.options[queue].name} (${queue}): every ${dequeue.intervalMs}ms, exec=${describeExec(dequeue)}`
            );
            this.schedule(queue, dequeue.intervalMs);
        });
    }

    /**
     * Processes the queue once. Never throws.
     * A call while a run is in progress on the same queue returns that run.
     * Does nothing (empty result) when `dequeue` is not enabled on the queue, or after `stop()`.
     */
    public async drain(queue: PostinoQueueName): Promise<PostinoDrainResult> {
        const inProgress = this.running.get(queue);
        if (inProgress) {
            return inProgress;
        }

        const queueOption = this.options[queue];
        if (this.stopped || !queueOption.dequeue?.enable) {
            return emptyResult();
        }

        const run = this.run(queue, queueOption, queueOption.dequeue).finally(
            () => {
                this.running.delete(queue);
            }
        );
        this.running.set(queue, run);
        return run;
    }

    /** Stops the scheduled runs and waits for the runs in progress (at most `SHUTDOWN_TIMEOUT_MS`). Never throws. */
    public async stop() {
        this.stopped = true;
        this.timers.forEach((timer) => clearTimeout(timer));
        this.timers.clear();

        const inProgress = [...this.running.values()];
        if (!inProgress.length) {
            return;
        }

        this.logger.log(
            `Dequeuer stopping. Waiting for ${inProgress.length} run(s) in progress...`
        );
        const res = await runWithTimeout(
            () => Promise.allSettled(inProgress),
            PostinoDequeuer.SHUTDOWN_TIMEOUT_MS
        );
        if (res === "TIMEOUT") {
            this.logger.warn(
                `Dequeuer runs still in progress after ${PostinoDequeuer.SHUTDOWN_TIMEOUT_MS}ms. Stopping anyway.`
            );
        }
    }

    public async onApplicationShutdown() {
        try {
            this.logger.log(`Application shutdown. Stopping dequeuer...`);
            await this.stop();
            await this.queue.onApplicationShutdown();
        } catch (err) {
            this.logger.error(`Error on shutting down dequeuer: ${err}`);
        }
    }

    private schedule(queue: PostinoQueueName, delay: number) {
        if (this.stopped) {
            return;
        }

        // the callback must never reject (unhandled rejection in a timer = process crash on Node >= 15)
        // and must always schedule the next run, whatever happened in this one
        const timer = setTimeout(async () => {
            this.timers.delete(queue);
            try {
                await this.drain(queue);
            } catch (err) {
                try {
                    this.logger.error(
                        `Dequeuer run on ${this.options[queue].name} failed: ${err}`
                    );
                } catch {
                    // a throwing logger must not stop the dequeuer
                }
            } finally {
                this.schedule(queue, delay);
            }
        }, delay);
        // never keep the process alive because of the dequeuer
        timer.unref();
        this.timers.set(queue, timer);
    }

    /**
     * Walks the list from the head. `position` only moves forward on references that stay in place:
     * a removed reference shifts the next ones left. Re-queued references go to the tail and are skipped
     * when met again in the same run (`seen`).
     * A run visits at most as many references as the list had when it started (`budget`): references appended
     * meanwhile (new failures, re-queued entries) wait for the next run, so a constant inflow cannot keep a run going.
     */
    private async run(
        queue: PostinoQueueName,
        queueOption: PostinoQueueOption,
        dequeue: PostinoDequeueOption
    ): Promise<PostinoDrainResult> {
        const result = emptyResult();
        const seen = new Set<string>();
        let position = 0;

        try {
            let budget = await this.queue.listLength(queueOption.name);
            while (!this.stopped && budget > 0) {
                const keys = await this.queue.readKeys(
                    queueOption.name,
                    position,
                    position + Math.min(dequeue.batchSize, budget) - 1
                );
                if (!keys.length) {
                    break;
                }

                for (const key of keys) {
                    if (this.stopped || budget <= 0) {
                        break;
                    }

                    budget -= 1;
                    if (seen.has(key)) {
                        position += 1;
                    } else {
                        seen.add(key);
                        const outcome = await this.processKey(
                            queue,
                            queueOption,
                            dequeue,
                            key
                        );
                        if (outcome === "kept") {
                            position += 1;
                            result.skipped += 1;
                        } else if (outcome === "lost") {
                            result.skipped += 1;
                        } else {
                            result[outcome] += 1;
                        }
                    }
                }
            }
        } catch (err) {
            this.logger.error(
                `Dequeuer run on ${queueOption.name} interrupted: ${err}`
            );
        }

        if (
            result.succeeded ||
            result.requeued ||
            result.exhausted ||
            result.removed
        ) {
            this.logger.log(
                `Dequeuer run on ${queueOption.name} completed: ${JSON.stringify(result)}`
            );
        }

        return result;
    }

    private async processKey(
        queue: PostinoQueueName,
        queueOption: PostinoQueueOption,
        dequeue: PostinoDequeueOption,
        key: string
    ): Promise<KeyOutcome> {
        const { name } = queueOption;
        const keyId = key.slice(key.lastIndexOf(":") + 1);
        const entry = await this.queue.getEntry<QueueEntry>(key);

        if (!entry || typeof entry !== "object") {
            this.logger.debug(
                `MessageId: ${keyId} | Entry ${key} expired or unreadable. Removing it from ${name}`
            );
            return (await this.queue.removeReference(name, key))
                ? "removed"
                : "lost";
        }

        // logs: the published message id (the entry id is in the key)
        const messageId = originalMessageId(queue, entry, keyId);

        if (entry.retry !== true) {
            this.logger.debug(
                `MessageId: ${messageId} | Entry ${key} is not retryable. Removing it from ${name}`
            );
            return (await this.queue.removeReference(name, key))
                ? "removed"
                : "lost";
        }

        // a failed entry waits `intervalMs` before its next attempt, whatever the number of instances
        if (!isDue(entry)) {
            return "kept";
        }

        // error queue 'auto': only an instance with a handler for the channel can process it, leave it to the others
        if (queue === "errorQueue" && dequeue.exec === "auto") {
            const channel = this.errorEntryChannel(
                entry as PostinoErrorQueueEntry
            );
            if (!channel || !this.subscriber?.isSubscribed(channel)) {
                this.logger.debug(
                    `MessageId: ${messageId} | No local handler for entry ${key} (channel ${channel}). Leaving it for another instance`
                );
                return "kept";
            }
        }

        // claim: only the instance that removes the reference processes the entry
        if (!(await this.queue.removeReference(name, key))) {
            return "lost";
        }

        // read it again: between the read above and the claim, another instance may have processed it
        // (and re-queued it with more attempts, or given up, or deleted it)
        const claimed = await this.queue.getEntry<QueueEntry>(key);
        if (!isRetryable(claimed)) {
            return "removed";
        }

        if (!isDue(claimed)) {
            // re-queued by another instance meanwhile: give the reference back, untouched
            await this.writeAfterClaim(key, "push back", () =>
                this.queue.pushReference(name, key)
            );
            return "lost";
        }

        const attempt = (claimed.attempts ?? 0) + 1;
        const context: PostinoDequeueContext = {
            queue,
            key,
            messageId: keyId,
            attempt,
            maxAttempts: dequeue.maxAttempts,
            logger: this.logger
        };

        try {
            await this.execWithTimeout(queue, dequeue, claimed, context);
        } catch (err) {
            return this.onFailure(
                queueOption,
                dequeue,
                key,
                claimed,
                messageId,
                context,
                err
            );
        }

        // Redis first, log after: a throwing logger must not leave the claimed entry half-handled
        try {
            await this.writeAfterClaim(key, "delete", () =>
                this.queue.deleteEntry(key)
            );
        } catch {
            // harmless: the entry is out of the list, it only stays readable until its TTL
        }

        this.logger.log(
            `MessageId: ${messageId} | Entry ${key} processed (attempt ${attempt}/${dequeue.maxAttempts}). Deleted`
        );
        return "succeeded";
    }

    private async onFailure(
        queueOption: PostinoQueueOption,
        dequeue: PostinoDequeueOption,
        key: string,
        entry: QueueEntry,
        messageId: string,
        { attempt }: PostinoDequeueContext,
        err: unknown
    ): Promise<KeyOutcome> {
        if (attempt < dequeue.maxAttempts) {
            const requeued = {
                ...entry,
                attempts: attempt,
                nextAttemptAt: Date.now() + dequeue.intervalMs
            };
            await this.writeAfterClaim(key, "re-queue", () =>
                this.queue.requeue(queueOption, key, requeued)
            );
            this.logger.warn(
                `MessageId: ${messageId} | Entry ${key} failed (attempt ${attempt}/${dequeue.maxAttempts}): ${err}. Re-queued`
            );
            return "requeued";
        }

        const exhausted = { ...entry, attempts: attempt, retry: false };
        await this.writeAfterClaim(key, "give up", () =>
            this.queue.updateEntry(key, exhausted)
        );
        this.logger.error(
            `MessageId: ${messageId} | Entry ${key} failed (attempt ${attempt}/${dequeue.maxAttempts}): ${err}. Giving up: kept with retry=false until its TTL`
        );
        return "exhausted";
    }

    /**
     * The reference of a claimed entry is already out of the list: a failed write would orphan it (never retried again).
     * Retries `WRITE_TRIES` times to ride out a Redis blip, then logs the orphaned key and rethrows (the run stops).
     */
    private async writeAfterClaim(
        key: string,
        action: string,
        write: () => Promise<unknown>
    ) {
        let tries = 0;
        while (true) {
            tries += 1;
            try {
                await write();
                return;
            } catch (err) {
                if (tries >= PostinoDequeuer.WRITE_TRIES) {
                    this.logger.error(
                        `Entry ${key}: ${action} failed ${tries} times: ${err}. The entry is out of the list: it will not be processed again`
                    );
                    throw err;
                }

                await sleep(tries * PostinoDequeuer.WRITE_RETRY_DELAY_MS);
            }
        }
    }

    /**
     * `exec` bounded by `execTimeoutMs`: a timeout counts as a failed attempt. The execution itself cannot be cancelled:
     * if it rejects later, the rejection is swallowed here (never an unhandled rejection).
     */
    private async execWithTimeout(
        queue: PostinoQueueName,
        dequeue: PostinoDequeueOption,
        entry: QueueEntry,
        context: PostinoDequeueContext
    ) {
        const execution = this.exec(queue, dequeue, entry, context);
        if (!dequeue.execTimeoutMs) {
            await execution;
            return;
        }

        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(
                () =>
                    reject(
                        new Error(
                            `exec timed out after ${dequeue.execTimeoutMs}ms`
                        )
                    ),
                dequeue.execTimeoutMs
            );
        });

        try {
            await Promise.race([execution, timeout]);
        } finally {
            clearTimeout(timer);
            execution.catch(() => undefined);
        }
    }

    private async exec(
        queue: PostinoQueueName,
        dequeue: PostinoDequeueOption,
        entry: QueueEntry,
        context: PostinoDequeueContext
    ) {
        if (dequeue.exec !== "auto") {
            await dequeue.exec(entry, context);
            return;
        }

        if (queue === "deadLetterQueue") {
            const { channel, message } = entry as PostinoDeadLetterEntry;
            const result = await this.publisher!.republish({
                channel,
                payload: message
            });
            if (!result.success) {
                throw new Error(result.error ?? "Publish failed");
            }

            return;
        }

        const errorEntry = entry as PostinoErrorQueueEntry;
        if (typeof errorEntry.message !== "string") {
            throw new Error(`Error queue entry has no message`);
        }

        const payload = JSON.parse(
            errorEntry.message
        ) as PostinoMessage<unknown>;
        await this.subscriber!.execute(
            this.errorEntryChannel(errorEntry)!,
            payload?.data
        );
    }

    /** The logical channel of an error queue entry (entries written by older versions only have `subscribeChannel`). */
    private errorEntryChannel(entry: PostinoErrorQueueEntry) {
        if (entry.channel) {
            return entry.channel;
        }

        try {
            return extractChannelName(entry.subscribeChannel, this.logger);
        } catch {
            return null;
        }
    }
}
