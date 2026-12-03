import {
    Injectable,
    Logger,
    type OnApplicationBootstrap,
    type OnApplicationShutdown
} from "@nestjs/common";
import type {
    PostinoDequeuer,
    PostinoDrainResult,
    PostinoQueueName
} from "redis-postino";

/**
 * Runs the dequeuer of the dead letter queue and of the error queue (`deadLetterQueue.dequeue` / `errorQueue.dequeue`).
 * Started on application bootstrap, stopped on shutdown. Does nothing when no queue has `dequeue.enable`.
 */
@Injectable()
export class PostinoDequeuerService
    implements OnApplicationBootstrap, OnApplicationShutdown
{
    private readonly logger = new Logger(PostinoDequeuerService.name, {
        timestamp: true
    });

    constructor(private readonly coreDequeuer: PostinoDequeuer) {}

    /** Processes the queue once, on demand. Never throws. */
    public async drain(queue: PostinoQueueName): Promise<PostinoDrainResult> {
        return this.coreDequeuer.drain(queue);
    }

    public onApplicationBootstrap() {
        this.coreDequeuer.start();
    }

    public async onApplicationShutdown() {
        if (!this.coreDequeuer.enabled) {
            return;
        }

        this.logger.log(`Application shutdown. Stopping dequeuer...`);
        await this.coreDequeuer.onApplicationShutdown();
    }
}
