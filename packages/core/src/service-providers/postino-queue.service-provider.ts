import type { PostinoLogger } from "../types/logger.type.js";
import type {
    PostinoOptions,
    PostinoQueueOption
} from "../types/options.type.js";
import { getQueueEntryKey } from "../utils/cluster.utils.js";
import type { PostinoRedisConnection } from "../types/redis-client.type.js";
import { LazyRedisConnection } from "../utils/connection.utils.js";
import { isClusterMode } from "../utils/options.utils.js";

/**
 * Writes entries on the dead letter queue and on the error queue.
 * The connection is opened lazily and closed after `MAX_CONNECTION_TIME` of inactivity.
 * After `onApplicationShutdown()` it still works (the instance is a process-wide singleton: an application can be
 * recreated in the same process), but every connection opened afterwards is closed as soon as it is idle,
 * so a late write (e.g. a dequeuer entry still in progress) never keeps the process alive.
 */
export class PostinoQueue {
    public static readonly MAX_CONNECTION_TIME = 300000; // 5 minutes

    private readonly connection: LazyRedisConnection;
    private readonly logger: PostinoLogger;
    private readonly cluster: boolean;
    private timeoutObj?: NodeJS.Timeout;
    private shutDown = false;
    /** Operations using the connection right now: after shutdown it is closed when this drops to 0. */
    private inFlight = 0;

    constructor(options: PostinoOptions, logger: PostinoLogger) {
        this.logger = logger;
        this.cluster = isClusterMode(options);
        this.connection = new LazyRedisConnection(
            options,
            "queueManager",
            logger
        );
    }

    /**
     * Never throws: errors are logged.
     * `sourceMessageId`: the id the message was published with, for the logs, when the entry has an id of its own
     * (error queue). The DLQ entry uses the published id itself.
     */
    public async addToQueue(
        queueOption: PostinoQueueOption,
        messageId: string,
        message: object,
        sourceMessageId?: string
    ) {
        const logId = sourceMessageId ?? messageId;
        try {
            if (!queueOption.enable) {
                return;
            }

            const { name, ttlInSeconds } = queueOption;
            this.logger.debug(
                `MessageId: ${logId} | Adding message ${messageId} to ${name} queue with ttl ${ttlInSeconds}`
            );
            // in cluster mode the entry key carries a hash tag: entry and list must live in the same slot
            await this.write(
                queueOption,
                getQueueEntryKey(name, messageId, this.cluster),
                message
            );
        } catch (err) {
            this.logger.error(
                `MessageId: ${logId} | An error occurred while adding message ${messageId} on queue ${queueOption?.name}: ${err}`
            );
        }
    }

    /*
     * Dequeuer primitives (@internal). Unlike `addToQueue` they throw on Redis errors:
     * the dequeuer must tell "entry expired" from "Redis unavailable".
     * Every key read from the list `name` already has the right format (hash-tagged in cluster mode).
     */

    /** @internal `LLEN name`. */
    public async listLength(name: string): Promise<number> {
        return this.withConnection(async (redis) =>
            Number(await redis.lLen(name))
        );
    }

    /** @internal `LRANGE name start stop` (inclusive). */
    public async readKeys(
        name: string,
        start: number,
        stop: number
    ): Promise<string[]> {
        return this.withConnection((redis) => redis.lRange(name, start, stop));
    }

    /** @internal The parsed entry, `null` if it expired, `undefined` if it is not valid JSON. */
    public async getEntry<E>(key: string): Promise<E | null | undefined> {
        const raw = await this.withConnection((redis) => redis.get(key));
        if (raw === null || raw === undefined) {
            return null;
        }

        try {
            return JSON.parse(String(raw)) as E;
        } catch {
            return undefined;
        }
    }

    /**
     * @internal Removes one reference to `key` from the list (`LREM name 1 key`).
     * @returns `true` only for the caller that actually removed it: used to claim an entry across instances.
     */
    public async removeReference(name: string, key: string): Promise<boolean> {
        return this.withConnection(
            async (redis) => Number(await redis.lRem(name, 1, key)) === 1
        );
    }

    /** @internal Deletes an entry key. */
    public async deleteEntry(key: string) {
        await this.withConnection((redis) => redis.del(key));
    }

    /** @internal Writes the entry again (fresh TTL) and pushes its reference to the tail of the list. */
    public async requeue(
        queueOption: PostinoQueueOption,
        key: string,
        entry: object
    ) {
        await this.write(queueOption, key, entry);
    }

    /** @internal Pushes a reference back to the tail of the list, without touching the entry (nor its TTL). */
    public async pushReference(name: string, key: string) {
        await this.withConnection((redis) => redis.rPush(name, key));
    }

    /**
     * @internal Overwrites the entry, keeping its remaining TTL, without touching the list.
     * `XX`: does nothing if the entry expired meanwhile (`KEEPTTL` on a missing key would create it without TTL).
     */
    public async updateEntry(key: string, entry: object) {
        await this.withConnection((redis) =>
            redis.set(key, JSON.stringify(entry), {
                expiration: "KEEPTTL",
                condition: "XX"
            })
        );
    }

    private async write(
        queueOption: PostinoQueueOption,
        key: string,
        entry: object
    ) {
        const { name, ttlInSeconds } = queueOption;
        await this.withConnection((redis) =>
            redis
                .multi()
                .setEx(key, ttlInSeconds, JSON.stringify(entry))
                .rPush(name, key)
                .expire(name, ttlInSeconds)
                .exec()
        );
    }

    private async withConnection<T>(
        operation: (redis: PostinoRedisConnection) => Promise<T>
    ): Promise<T> {
        this.inFlight += 1;
        try {
            const redis = await this.connection.get();
            if (!this.shutDown) {
                this.resetTimeout();
            }

            return await operation(redis);
        } finally {
            this.inFlight -= 1;
            if (this.shutDown && this.inFlight === 0) {
                // after shutdown: never leave a connection open behind a late write
                await this.connection.close();
            }
        }
    }

    private resetTimeout() {
        clearTimeout(this.timeoutObj);
        this.timeoutObj = setTimeout(async () => {
            try {
                this.logger.log(
                    `Redis queue manager has been inactive for ${PostinoQueue.MAX_CONNECTION_TIME}ms. Closing instance...`
                );
                await this.connection.close();
            } catch (err) {
                this.logger.error(
                    `An error occurred while closing queueManager instance ${err}`
                );
            }
        }, PostinoQueue.MAX_CONNECTION_TIME);
        // never keep the process alive because of the idle timer
        this.timeoutObj.unref();
    }

    public async onApplicationShutdown() {
        try {
            this.logger.log(
                `Application shutdown. Closing queue Redis connection...`
            );
            this.shutDown = true;
            clearTimeout(this.timeoutObj);
            await this.connection.close();
        } catch (err) {
            this.logger.error(`Error on shutting down queue: ${err}`);
        }
    }
}
