import { Inject, Injectable, Logger } from '@nestjs/common';
import axios, { AxiosError } from 'axios';
import { Job, Queue } from 'bullmq';
import Redis from 'ioredis';
import {
  DELIVERY_LOG_TTL_SECONDS,
  ENDPOINT_DISABLED_STATUS,
  NON_RETRYABLE_STATUSES,
  WEBHOOK_DELIVERY_KEY_PREFIX,
  WEBHOOK_DLQ_KEY_PREFIX,
  WEBHOOK_SENDER_REDIS,
} from './webhook-sender.constants';
import { DeliveryAttempt, DlqEntry, WebhookJobData } from './webhook-sender.interfaces';
import { WebhookSenderSigner } from './webhook-sender.signer';

@Injectable()
export class WebhookSenderProcessor {
  private readonly logger = new Logger(WebhookSenderProcessor.name);

  constructor(
    private readonly signer: WebhookSenderSigner,
    @Inject(WEBHOOK_SENDER_REDIS) private readonly redis: Redis,
  ) {}

  /**
   * Process a single webhook delivery job.
   * Called by the BullMQ worker for each attempt.
   * Throws on retryable failures so BullMQ retries automatically.
   */
  async process(job: Job<WebhookJobData>, dlqQueue: Queue<WebhookJobData>): Promise<void> {
    const data = job.data;
    const attempt = (job.attemptsMade ?? 0) + 1;
    const startedAt = Date.now();

    this.logger.debug(`Delivering webhook ${data.webhookId} attempt ${attempt} → ${data.url}`);

    const body = JSON.stringify({ event: data.event, payload: data.payload });
    const headers = this.buildHeaders(data, body);

    try {
      const response = await axios.post(data.url, body, {
        headers,
        timeout: data.timeoutMs,
        validateStatus: () => true, // handle all statuses manually
      });

      const durationMs = Date.now() - startedAt;
      const { status } = response;

      if (status >= 200 && status < 300) {
        await this.logAttempt(data, attempt, 'success', status, durationMs);
        this.logger.debug(`Webhook ${data.webhookId} delivered (${status}) in ${durationMs}ms`);
        return;
      }

      // Permanent failure — do not retry
      if (NON_RETRYABLE_STATUSES.has(status)) {
        await this.logAttempt(data, attempt, 'dead_lettered', status, durationMs);
        await this.moveToDlq(data, dlqQueue, `Non-retryable status: ${status}`, attempt);
        return;
      }

      // Retryable failure — throw so BullMQ retries
      await this.logAttempt(data, attempt, 'retrying', status, durationMs);
      throw new Error(`Webhook delivery failed with status ${status}`);
    } catch (err) {
      if (err instanceof AxiosError) {
        const durationMs = Date.now() - startedAt;
        const code = err.code ?? 'NETWORK_ERROR';
        await this.logAttempt(data, attempt, 'retrying', undefined, durationMs, code);
        throw new Error(`Network error: ${code}`);
      }
      // Swallow our own permanent-failure sentinel (DLQ already handled above)
      if ((err as Error).message?.startsWith('Non-retryable status:')) {
        return;
      }
      // Re-throw retryable errors (e.g. "Webhook delivery failed with status 5xx/429")
      throw err;
    }
  }

  /**
   * Called by BullMQ when a job has exhausted all attempts.
   */
  async onFailed(job: Job<WebhookJobData>, dlqQueue: Queue<WebhookJobData>, error: Error): Promise<void> {
    const data = job.data;
    if (!data.dlqEnabled) return;

    const alreadyDead = await this.redis.exists(`${WEBHOOK_DLQ_KEY_PREFIX}:${data.webhookId}`);
    if (alreadyDead) return;

    await this.moveToDlq(data, dlqQueue, error.message, job.attemptsMade);
  }

  // ─── Internals ────────────────────────────────────────────────────────────

  private buildHeaders(data: WebhookJobData, body: string): Record<string, string> {
    const signed = this.signer.sign(data.webhookId, body, data.secret, data.signingStyle);
    return {
      'content-type': 'application/json',
      'user-agent': 'nestjs-webhook-sender/1.0.0',
      ...signed,
    };
  }

  private async logAttempt(
    data: WebhookJobData,
    attempt: number,
    status: 'success' | 'failed' | 'retrying' | 'dead_lettered',
    statusCode?: number,
    durationMs?: number,
    error?: string,
  ): Promise<void> {
    const entry: DeliveryAttempt = {
      attempt,
      status,
      statusCode,
      durationMs,
      timestamp: Date.now(),
      error,
    };

    const key = `${WEBHOOK_DELIVERY_KEY_PREFIX}:${data.webhookId}`;
    await this.redis.rpush(key, JSON.stringify(entry));
    await this.redis.expire(key, DELIVERY_LOG_TTL_SECONDS);
  }

  private async moveToDlq(
    data: WebhookJobData,
    dlqQueue: Queue<WebhookJobData>,
    reason: string,
    attempts: number,
  ): Promise<void> {
    if (!data.dlqEnabled) return;

    const dlqEntry: DlqEntry = {
      webhookId: data.webhookId,
      url: data.url,
      event: data.event,
      payload: data.payload,
      secret: data.secret,
      failureReason: reason,
      attempts,
      deadLetteredAt: Date.now(),
      metadata: data.metadata,
    };

    await this.redis.set(
      `${WEBHOOK_DLQ_KEY_PREFIX}:${data.webhookId}`,
      JSON.stringify(dlqEntry),
      'EX',
      DELIVERY_LOG_TTL_SECONDS,
    );

    // Add to DLQ queue for visibility / manual replay
    await dlqQueue.add('dlq', data, { removeOnComplete: false, removeOnFail: false });

    this.logger.warn(`Webhook ${data.webhookId} dead-lettered after ${attempts} attempts: ${reason}`);
  }
}
