import { Inject, Injectable, Logger, NotFoundException, OnModuleDestroy } from '@nestjs/common';
import { Job, Queue, Worker } from 'bullmq';
import Redis from 'ioredis';
import { randomUUID } from 'crypto';
import {
  DEFAULT_INITIAL_DELAY_MS,
  DEFAULT_JITTER,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_TIMEOUT_MS,
  RETRY_DELAYS_MS,
  WEBHOOK_DELIVERY_KEY_PREFIX,
  WEBHOOK_DLQ_KEY_PREFIX,
  WEBHOOK_DLQ_NAME,
  WEBHOOK_QUEUE_NAME,
  WEBHOOK_SENDER_OPTIONS,
  WEBHOOK_SENDER_REDIS,
} from './webhook-sender.constants';
import {
  DeliveryAttempt,
  DeliveryLog,
  DlqEntry,
  SendWebhookDto,
  WebhookJobData,
  WebhookSenderModuleOptions,
} from './webhook-sender.interfaces';
import { WebhookSenderProcessor } from './webhook-sender.processor';

@Injectable()
export class WebhookSenderService implements OnModuleDestroy {
  private readonly logger = new Logger(WebhookSenderService.name);
  private readonly queue: Queue<WebhookJobData>;
  private readonly dlqQueue: Queue<WebhookJobData>;
  private readonly worker: Worker<WebhookJobData>;

  constructor(
    @Inject(WEBHOOK_SENDER_REDIS) private readonly redis: Redis,
    @Inject(WEBHOOK_SENDER_OPTIONS) private readonly options: WebhookSenderModuleOptions,
    private readonly processor: WebhookSenderProcessor,
  ) {
    const connection = this.redis;

    this.queue = new Queue<WebhookJobData>(WEBHOOK_QUEUE_NAME, { connection });
    this.dlqQueue = new Queue<WebhookJobData>(WEBHOOK_DLQ_NAME, { connection });

    const maxAttempts = options.delivery?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;

    this.worker = new Worker<WebhookJobData>(
      WEBHOOK_QUEUE_NAME,
      async (job: Job<WebhookJobData>) => {
        await this.processor.process(job, this.dlqQueue);
      },
      {
        connection,
        settings: {
          backoffStrategy: (attemptsMade: number) =>
            this.calculateDelay(attemptsMade),
        },
      },
    );

    this.worker.on('failed', async (job, error) => {
      if (!job) return;
      if (job.attemptsMade >= maxAttempts) {
        await this.processor.onFailed(job, this.dlqQueue, error);
      }
    });

    this.worker.on('error', (err) => {
      this.logger.error('Worker error', err.message);
    });
  }

  // ─── Public API ───────────────────────────────────────────────────────────

  /**
   * Queue a webhook for delivery.
   * Returns the webhookId for tracking.
   */
  async send(dto: SendWebhookDto): Promise<string> {
    const webhookId = dto.webhookId ?? `wh_${randomUUID().replace(/-/g, '')}`;
    const maxAttempts = this.options.delivery?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const timeoutMs = this.options.delivery?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const signingStyle = this.options.signing?.style ?? 'standard';
    const dlqEnabled = this.options.dlq?.enabled ?? true;

    const jobData: WebhookJobData = {
      webhookId,
      url: dto.url,
      event: dto.event,
      payload: dto.payload,
      secret: dto.secret,
      signingStyle,
      timeoutMs,
      dlqEnabled,
      attempt: 1,
      metadata: dto.metadata,
    };

    await this.queue.add(webhookId, jobData, {
      attempts: maxAttempts,
      backoff: { type: 'custom' },
      jobId: webhookId,
      removeOnComplete: { age: 86400 },
      removeOnFail: false,
    });

    this.logger.log(`Queued webhook ${webhookId} → ${dto.url} (event: ${dto.event})`);
    return webhookId;
  }

  /**
   * Get full delivery log for a webhookId.
   */
  async listDeliveries(webhookId: string): Promise<DeliveryLog> {
    const key = `${WEBHOOK_DELIVERY_KEY_PREFIX}:${webhookId}`;
    const raw = await this.redis.lrange(key, 0, -1);

    const attempts: DeliveryAttempt[] = raw.map((r) => JSON.parse(r) as DeliveryAttempt);
    const last = attempts[attempts.length - 1];

    // Check DLQ
    const dlqRaw = await this.redis.get(`${WEBHOOK_DLQ_KEY_PREFIX}:${webhookId}`);
    const dlqEntry: DlqEntry | null = dlqRaw ? JSON.parse(dlqRaw) : null;

    const finalStatus = last?.status ?? (dlqEntry ? 'dead_lettered' : 'retrying');

    return {
      webhookId,
      url: dlqEntry?.url ?? attempts[0]?.status ? '' : '',
      event: dlqEntry?.event ?? '',
      attempts,
      finalStatus,
      metadata: dlqEntry?.metadata,
    };
  }

  /**
   * Re-queue a dead-lettered webhook for delivery.
   */
  async replay(webhookId: string): Promise<string> {
    const key = `${WEBHOOK_DLQ_KEY_PREFIX}:${webhookId}`;
    const raw = await this.redis.get(key);

    if (!raw) {
      throw new NotFoundException(`No dead-lettered webhook found for id: ${webhookId}`);
    }

    const dlqEntry: DlqEntry = JSON.parse(raw);

    // Remove from DLQ before re-queuing
    await this.redis.del(key);

    const newId = await this.send({
      url: dlqEntry.url,
      event: dlqEntry.event,
      payload: dlqEntry.payload,
      secret: dlqEntry.secret,
      webhookId: `${webhookId}_replay_${Date.now()}`,
      metadata: dlqEntry.metadata,
    });

    this.logger.log(`Replaying dead-lettered webhook ${webhookId} as ${newId}`);
    return newId;
  }

  /**
   * Get a single DLQ entry.
   */
  async getDlqEntry(webhookId: string): Promise<DlqEntry | null> {
    const raw = await this.redis.get(`${WEBHOOK_DLQ_KEY_PREFIX}:${webhookId}`);
    return raw ? (JSON.parse(raw) as DlqEntry) : null;
  }

  // ─── Internals ────────────────────────────────────────────────────────────

  private calculateDelay(attemptsMade: number): number {
    const strategy = this.options.delivery?.backoff ?? 'svix';
    const jitter = this.options.delivery?.jitter ?? DEFAULT_JITTER;

    let delayMs: number;

    if (strategy === 'svix') {
      delayMs = RETRY_DELAYS_MS[attemptsMade] ?? RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1];
    } else if (strategy === 'exponential') {
      const base = this.options.delivery?.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
      delayMs = Math.pow(2, attemptsMade - 1) * base;
    } else {
      delayMs = this.options.delivery?.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
    }

    if (jitter && delayMs > 0) {
      const factor = 1 + (Math.random() * 0.4 - 0.2); // ±20%
      delayMs = Math.round(delayMs * factor);
    }

    return delayMs;
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker.close();
    await this.queue.close();
    await this.dlqQueue.close();
    if (this.redis.status === 'ready') {
      await this.redis.quit();
    }
  }
}
