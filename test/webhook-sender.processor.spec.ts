import 'reflect-metadata';
import nock from 'nock';
import { WebhookSenderProcessor } from '../src/webhook-sender.processor';
import { WebhookSenderSigner } from '../src/webhook-sender.signer';
import { WebhookJobData } from '../src/webhook-sender.interfaces';
import { WEBHOOK_DELIVERY_KEY_PREFIX, WEBHOOK_DLQ_KEY_PREFIX } from '../src/webhook-sender.constants';

// ─── Minimal mocks ────────────────────────────────────────────────────────────

class RedisMock {
  private store = new Map<string, string>();
  private lists = new Map<string, string[]>();

  async set(key: string, val: string, ..._args: unknown[]): Promise<'OK'> {
    this.store.set(key, val);
    return 'OK';
  }
  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }
  async exists(key: string): Promise<number> {
    return this.store.has(key) ? 1 : 0;
  }
  async rpush(key: string, val: string): Promise<number> {
    if (!this.lists.has(key)) this.lists.set(key, []);
    this.lists.get(key)!.push(val);
    return this.lists.get(key)!.length;
  }
  async lrange(key: string, _start: number, _end: number): Promise<string[]> {
    return this.lists.get(key) ?? [];
  }
  async expire(_key: string, _ttl: number): Promise<1> { return 1; }
  status = 'ready';
}

const makeJob = (overrides: Partial<WebhookJobData> = {}, attemptsMade = 0) => ({
  data: {
    webhookId: 'wh_test',
    url: 'http://example.com/hooks',
    event: 'order.created',
    payload: { id: 1 },
    secret: 'secret',
    signingStyle: 'standard' as const,
    timeoutMs: 5000,
    dlqEnabled: true,
    attempt: 1,
    ...overrides,
  },
  attemptsMade,
});

const makeDlqQueue = () => ({
  add: jest.fn().mockResolvedValue(undefined),
});

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('WebhookSenderProcessor', () => {
  let processor: WebhookSenderProcessor;
  let redis: RedisMock;

  beforeEach(() => {
    redis = new RedisMock();
    processor = new WebhookSenderProcessor(new WebhookSenderSigner(), redis as never);
    nock.cleanAll();
  });

  afterAll(() => {
    nock.cleanAll();
  });

  describe('process — successful delivery', () => {
    it('delivers successfully on 200 response', async () => {
      nock('http://example.com').post('/hooks').reply(200, 'ok');
      const job = makeJob();
      const dlq = makeDlqQueue();
      await expect(processor.process(job as never, dlq as never)).resolves.not.toThrow();
    });

    it('delivers successfully on 201 response', async () => {
      nock('http://example.com').post('/hooks').reply(201, 'created');
      const job = makeJob();
      const dlq = makeDlqQueue();
      await expect(processor.process(job as never, dlq as never)).resolves.not.toThrow();
    });

    it('logs success attempt to Redis', async () => {
      nock('http://example.com').post('/hooks').reply(200, 'ok');
      const job = makeJob();
      const dlq = makeDlqQueue();
      await processor.process(job as never, dlq as never);
      const logs = await redis.lrange(`${WEBHOOK_DELIVERY_KEY_PREFIX}:wh_test`, 0, -1);
      expect(logs.length).toBe(1);
      const entry = JSON.parse(logs[0]);
      expect(entry.status).toBe('success');
      expect(entry.statusCode).toBe(200);
    });

    it('attaches signing headers to request', async () => {
      let capturedHeaders: Record<string, string> = {};
      nock('http://example.com')
        .post('/hooks')
        .reply(function () {
          capturedHeaders = this.req.headers as Record<string, string>;
          return [200, 'ok'];
        });

      const job = makeJob();
      const dlq = makeDlqQueue();
      await processor.process(job as never, dlq as never);
      expect(capturedHeaders['webhook-id']).toBe('wh_test');
      expect(capturedHeaders['webhook-signature']).toMatch(/^v1,/);
    });

    it('attaches user-agent header', async () => {
      let capturedHeaders: Record<string, string> = {};
      nock('http://example.com')
        .post('/hooks')
        .reply(function () {
          capturedHeaders = this.req.headers as Record<string, string>;
          return [200, 'ok'];
        });

      await processor.process(makeJob() as never, makeDlqQueue() as never);
      expect(capturedHeaders['user-agent']).toContain('nestjs-webhook-sender');
    });
  });

  describe('process — retryable failures', () => {
    it('throws on 500 response so BullMQ retries', async () => {
      nock('http://example.com').post('/hooks').reply(500, 'error');
      const job = makeJob();
      const dlq = makeDlqQueue();
      await expect(processor.process(job as never, dlq as never)).rejects.toThrow('500');
    });

    it('throws on 503 response so BullMQ retries', async () => {
      nock('http://example.com').post('/hooks').reply(503, 'unavailable');
      const job = makeJob();
      const dlq = makeDlqQueue();
      await expect(processor.process(job as never, dlq as never)).rejects.toThrow();
    });

    it('throws on 429 Too Many Requests so BullMQ retries', async () => {
      nock('http://example.com').post('/hooks').reply(429, 'rate limited');
      const job = makeJob();
      const dlq = makeDlqQueue();
      await expect(processor.process(job as never, dlq as never)).rejects.toThrow();
    });

    it('throws on network error so BullMQ retries', async () => {
      nock('http://example.com').post('/hooks').replyWithError('ECONNREFUSED');
      const job = makeJob();
      const dlq = makeDlqQueue();
      await expect(processor.process(job as never, dlq as never)).rejects.toThrow();
    });

    it('logs retrying status on 500', async () => {
      nock('http://example.com').post('/hooks').reply(500, 'error');
      try { await processor.process(makeJob() as never, makeDlqQueue() as never); } catch {}
      const logs = await redis.lrange(`${WEBHOOK_DELIVERY_KEY_PREFIX}:wh_test`, 0, -1);
      expect(logs.length).toBe(1);
      expect(JSON.parse(logs[0]).status).toBe('retrying');
    });
  });

  describe('process — non-retryable failures', () => {
    it('does not throw on 400 — goes to DLQ', async () => {
      nock('http://example.com').post('/hooks').reply(400, 'bad request');
      const job = makeJob();
      const dlq = makeDlqQueue();
      await expect(processor.process(job as never, dlq as never)).resolves.not.toThrow();
      expect(dlq.add).toHaveBeenCalledWith('dlq', expect.anything(), expect.anything());
    });

    it('does not throw on 401 — goes to DLQ', async () => {
      nock('http://example.com').post('/hooks').reply(401, 'unauthorized');
      const dlq = makeDlqQueue();
      await expect(processor.process(makeJob() as never, dlq as never)).resolves.not.toThrow();
      expect(dlq.add).toHaveBeenCalled();
    });

    it('does not throw on 403 — goes to DLQ', async () => {
      nock('http://example.com').post('/hooks').reply(403, 'forbidden');
      const dlq = makeDlqQueue();
      await expect(processor.process(makeJob() as never, dlq as never)).resolves.not.toThrow();
      expect(dlq.add).toHaveBeenCalled();
    });

    it('goes to DLQ immediately on 410 Gone', async () => {
      nock('http://example.com').post('/hooks').reply(410, 'gone');
      const dlq = makeDlqQueue();
      await processor.process(makeJob() as never, dlq as never);
      expect(dlq.add).toHaveBeenCalled();
      const dlqKey = await redis.get(`${WEBHOOK_DLQ_KEY_PREFIX}:wh_test`);
      expect(dlqKey).not.toBeNull();
    });

    it('logs dead_lettered status on non-retryable failure', async () => {
      nock('http://example.com').post('/hooks').reply(400, 'bad request');
      await processor.process(makeJob() as never, makeDlqQueue() as never);
      const logs = await redis.lrange(`${WEBHOOK_DELIVERY_KEY_PREFIX}:wh_test`, 0, -1);
      expect(JSON.parse(logs[0]).status).toBe('dead_lettered');
    });

    it('does not add to DLQ when dlqEnabled=false', async () => {
      nock('http://example.com').post('/hooks').reply(400, 'bad request');
      const job = makeJob({ dlqEnabled: false });
      const dlq = makeDlqQueue();
      await processor.process(job as never, dlq as never);
      expect(dlq.add).not.toHaveBeenCalled();
    });
  });

  describe('onFailed', () => {
    it('moves to DLQ when max attempts exhausted', async () => {
      const job = makeJob({}, 6);
      const dlq = makeDlqQueue();
      await processor.onFailed(job as never, dlq as never, new Error('max retries'));
      expect(dlq.add).toHaveBeenCalled();
      const dlqEntry = await redis.get(`${WEBHOOK_DLQ_KEY_PREFIX}:wh_test`);
      expect(dlqEntry).not.toBeNull();
      expect(JSON.parse(dlqEntry!).failureReason).toBe('max retries');
    });

    it('does not double-add to DLQ if already dead-lettered', async () => {
      await redis.set(`${WEBHOOK_DLQ_KEY_PREFIX}:wh_test`, JSON.stringify({ webhookId: 'wh_test' }));
      const job = makeJob({}, 6);
      const dlq = makeDlqQueue();
      await processor.onFailed(job as never, dlq as never, new Error('max retries'));
      expect(dlq.add).not.toHaveBeenCalled();
    });

    it('does nothing when dlqEnabled=false', async () => {
      const job = makeJob({ dlqEnabled: false }, 6);
      const dlq = makeDlqQueue();
      await processor.onFailed(job as never, dlq as never, new Error('max retries'));
      expect(dlq.add).not.toHaveBeenCalled();
    });
  });
});
