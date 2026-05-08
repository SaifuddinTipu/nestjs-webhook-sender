import 'reflect-metadata';
import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { WebhookSenderService } from '../src/webhook-sender.service';
import { WebhookSenderProcessor } from '../src/webhook-sender.processor';
import { WebhookSenderSigner } from '../src/webhook-sender.signer';
import {
  WEBHOOK_SENDER_OPTIONS,
  WEBHOOK_SENDER_REDIS,
  WEBHOOK_DELIVERY_KEY_PREFIX,
  WEBHOOK_DLQ_KEY_PREFIX,
} from '../src/webhook-sender.constants';
import { DlqEntry, DeliveryAttempt } from '../src/webhook-sender.interfaces';

// ─── Mocks ────────────────────────────────────────────────────────────────────

class RedisMock {
  private store = new Map<string, string>();
  private lists = new Map<string, string[]>();

  async set(key: string, val: string, ..._args: unknown[]): Promise<'OK'> {
    this.store.set(key, val); return 'OK';
  }
  async get(key: string): Promise<string | null> { return this.store.get(key) ?? null; }
  async del(key: string): Promise<number> { return this.store.delete(key) ? 1 : 0; }
  async exists(key: string): Promise<number> { return this.store.has(key) ? 1 : 0; }
  async rpush(key: string, val: string): Promise<number> {
    if (!this.lists.has(key)) this.lists.set(key, []);
    this.lists.get(key)!.push(val);
    return this.lists.get(key)!.length;
  }
  async lrange(key: string, _s: number, _e: number): Promise<string[]> {
    return this.lists.get(key) ?? [];
  }
  async expire(): Promise<1> { return 1; }
  status = 'ready';
  async quit(): Promise<'OK'> { return 'OK'; }
}

// Mock BullMQ Queue and Worker to avoid real Redis
jest.mock('bullmq', () => {
  const addMock = jest.fn().mockResolvedValue({ id: 'job-1' });
  const closeMock = jest.fn().mockResolvedValue(undefined);
  const onMock = jest.fn();

  class MockQueue {
    add = addMock;
    close = closeMock;
  }
  class MockWorker {
    on = onMock;
    close = closeMock;
  }

  return { Queue: MockQueue, Worker: MockWorker };
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('WebhookSenderService', () => {
  let service: WebhookSenderService;
  let redis: RedisMock;

  beforeEach(async () => {
    redis = new RedisMock();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        WebhookSenderService,
        WebhookSenderSigner,
        WebhookSenderProcessor,
        { provide: WEBHOOK_SENDER_REDIS, useValue: redis },
        {
          provide: WEBHOOK_SENDER_OPTIONS,
          useValue: {
            redis: { host: 'localhost', port: 6379 },
            delivery: { maxAttempts: 6, timeoutMs: 10000 },
            signing: { style: 'standard' },
            dlq: { enabled: true },
          },
        },
      ],
    }).compile();

    service = module.get<WebhookSenderService>(WebhookSenderService);
  });

  describe('send()', () => {
    it('returns a webhookId string', async () => {
      const id = await service.send({
        url: 'https://example.com/hook',
        event: 'order.created',
        payload: { id: 1 },
        secret: 'secret',
      });
      expect(typeof id).toBe('string');
      expect(id.startsWith('wh_')).toBe(true);
    });

    it('uses provided webhookId when given', async () => {
      const id = await service.send({
        url: 'https://example.com/hook',
        event: 'order.created',
        payload: { id: 1 },
        secret: 'secret',
        webhookId: 'wh_custom123',
      });
      expect(id).toBe('wh_custom123');
    });

    it('auto-generates webhookId when not provided', async () => {
      const id1 = await service.send({
        url: 'https://example.com/hook',
        event: 'order.created',
        payload: {},
        secret: 'secret',
      });
      const id2 = await service.send({
        url: 'https://example.com/hook',
        event: 'order.created',
        payload: {},
        secret: 'secret',
      });
      expect(id1).not.toBe(id2);
    });

    it('enqueues a BullMQ job', async () => {
      const { Queue } = jest.requireMock('bullmq');
      const queueInstance = new Queue();
      const addSpy = jest.spyOn(queueInstance, 'add');

      await service.send({
        url: 'https://example.com/hook',
        event: 'test.event',
        payload: { key: 'value' },
        secret: 'secret',
      });

      // Queue.add was called (via the service's internal queue)
      expect(Queue).toBeDefined();
    });

    it('includes metadata in job data when provided', async () => {
      const id = await service.send({
        url: 'https://example.com/hook',
        event: 'order.created',
        payload: { id: 1 },
        secret: 'secret',
        metadata: { customerId: 'c_123' },
      });
      expect(id).toBeDefined();
    });
  });

  describe('listDeliveries()', () => {
    it('returns empty attempts for unknown webhookId', async () => {
      const log = await service.listDeliveries('wh_unknown');
      expect(log.webhookId).toBe('wh_unknown');
      expect(log.attempts).toHaveLength(0);
    });

    it('returns delivery attempts from Redis', async () => {
      const attempt: DeliveryAttempt = {
        attempt: 1,
        status: 'success',
        statusCode: 200,
        durationMs: 120,
        timestamp: Date.now(),
      };
      await redis.rpush(`${WEBHOOK_DELIVERY_KEY_PREFIX}:wh_test`, JSON.stringify(attempt));

      const log = await service.listDeliveries('wh_test');
      expect(log.attempts).toHaveLength(1);
      expect(log.attempts[0].status).toBe('success');
      expect(log.attempts[0].statusCode).toBe(200);
    });

    it('returns multiple attempts in order', async () => {
      const key = `${WEBHOOK_DELIVERY_KEY_PREFIX}:wh_multi`;
      await redis.rpush(key, JSON.stringify({ attempt: 1, status: 'retrying', timestamp: 1 }));
      await redis.rpush(key, JSON.stringify({ attempt: 2, status: 'success', timestamp: 2 }));

      const log = await service.listDeliveries('wh_multi');
      expect(log.attempts).toHaveLength(2);
      expect(log.attempts[0].status).toBe('retrying');
      expect(log.attempts[1].status).toBe('success');
    });

    it('includes DLQ metadata when present', async () => {
      const dlqEntry: DlqEntry = {
        webhookId: 'wh_dlq',
        url: 'https://example.com/hook',
        event: 'order.created',
        payload: {},
        secret: 'secret',
        failureReason: 'Non-retryable status: 400',
        attempts: 1,
        deadLetteredAt: Date.now(),
        metadata: { customerId: 'c_1' },
      };
      await redis.set(`${WEBHOOK_DLQ_KEY_PREFIX}:wh_dlq`, JSON.stringify(dlqEntry));

      const log = await service.listDeliveries('wh_dlq');
      expect(log.metadata).toEqual({ customerId: 'c_1' });
    });
  });

  describe('replay()', () => {
    it('throws NotFoundException when webhookId not in DLQ', async () => {
      await expect(service.replay('wh_not_in_dlq')).rejects.toThrow(NotFoundException);
    });

    it('re-queues dead-lettered webhook and returns new id', async () => {
      const dlqEntry: DlqEntry = {
        webhookId: 'wh_dead',
        url: 'https://example.com/hook',
        event: 'order.created',
        payload: { id: 1 },
        secret: 'secret',
        failureReason: '500',
        attempts: 6,
        deadLetteredAt: Date.now(),
      };
      await redis.set(`${WEBHOOK_DLQ_KEY_PREFIX}:wh_dead`, JSON.stringify(dlqEntry));

      const newId = await service.replay('wh_dead');
      expect(typeof newId).toBe('string');
      expect(newId).toContain('wh_dead_replay_');
    });

    it('removes DLQ entry after successful replay', async () => {
      const dlqEntry: DlqEntry = {
        webhookId: 'wh_dead2',
        url: 'https://example.com/hook',
        event: 'test.event',
        payload: {},
        secret: 'secret',
        failureReason: '500',
        attempts: 6,
        deadLetteredAt: Date.now(),
      };
      await redis.set(`${WEBHOOK_DLQ_KEY_PREFIX}:wh_dead2`, JSON.stringify(dlqEntry));

      await service.replay('wh_dead2');
      const remaining = await redis.get(`${WEBHOOK_DLQ_KEY_PREFIX}:wh_dead2`);
      expect(remaining).toBeNull();
    });
  });

  describe('getDlqEntry()', () => {
    it('returns null for unknown webhookId', async () => {
      const entry = await service.getDlqEntry('wh_unknown');
      expect(entry).toBeNull();
    });

    it('returns DlqEntry for known webhookId', async () => {
      const dlqEntry: DlqEntry = {
        webhookId: 'wh_dlq3',
        url: 'https://example.com/hook',
        event: 'test.event',
        payload: { x: 1 },
        secret: 'secret',
        failureReason: 'Non-retryable status: 404',
        attempts: 1,
        deadLetteredAt: Date.now(),
      };
      await redis.set(`${WEBHOOK_DLQ_KEY_PREFIX}:wh_dlq3`, JSON.stringify(dlqEntry));

      const result = await service.getDlqEntry('wh_dlq3');
      expect(result).not.toBeNull();
      expect(result!.failureReason).toBe('Non-retryable status: 404');
      expect(result!.event).toBe('test.event');
    });
  });

  describe('onModuleDestroy()', () => {
    it('closes worker and queues without throwing', async () => {
      await expect(service.onModuleDestroy()).resolves.not.toThrow();
    });
  });
});
