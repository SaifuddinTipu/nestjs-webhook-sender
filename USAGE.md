# nestjs-webhook-sender — Usage Guide

A production-ready webhook delivery system for NestJS with signed payloads, automatic retries, dead-letter queue, and multi-style HMAC signing.

---

## Table of Contents

1. [Installation](#installation)
2. [How It Works](#how-it-works)
3. [Module Setup](#module-setup)
4. [Sending Webhooks](#sending-webhooks)
5. [Signing Styles](#signing-styles)
6. [Retry Schedule](#retry-schedule)
7. [Dead-Letter Queue (DLQ)](#dead-letter-queue-dlq)
8. [Delivery Logs & Dashboard](#delivery-logs--dashboard)
9. [Verifying Signatures (Consumer Side)](#verifying-signatures-consumer-side)
10. [Real-World Scenarios](#real-world-scenarios)
11. [Testing Guide](#testing-guide)
12. [Troubleshooting](#troubleshooting)

---

## Installation

```bash
npm install nestjs-webhook-sender
```

Peer dependencies (install if not already present):

```bash
npm install @nestjs/common @nestjs/core bullmq ioredis axios
```

**Requirements:**
- Node.js ≥ 18
- Redis ≥ 6 (BullMQ requires it)
- NestJS ≥ 10

---

## How It Works

```
Your Service
    │
    │  webhookSenderService.send({ url, payload, secret })
    ▼
┌─────────────────────────────────┐
│         BullMQ Queue            │  ← job enqueued in Redis
│  (webhooks-delivery)            │
└─────────────────────────────────┘
    │
    │  Worker picks up job
    ▼
┌─────────────────────────────────┐
│      WebhookSenderProcessor     │
│  1. Signs payload (HMAC-SHA256) │
│  2. Sends HTTP POST via axios   │
│  3. Checks response status      │
└─────────────────────────────────┘
    │
    ├─── 2xx → ✅ Success, logs delivery
    │
    ├─── 5xx / 429 / network error
    │         → 🔄 BullMQ retries with backoff
    │            (up to 6 attempts)
    │
    └─── 4xx / 410
              → ☠️  Moves to DLQ immediately
                   (no retry — permanent failure)

Retry Schedule (Svix-inspired):
  Attempt 1 → immediate
  Attempt 2 → 5 seconds
  Attempt 3 → 5 minutes
  Attempt 4 → 30 minutes
  Attempt 5 → 2 hours
  Attempt 6 → 5 hours
  (each with ±20% jitter)

After all retries exhausted → DLQ
```

**Key design decisions:**
- Each delivery attempt is logged to Redis with status, status code, and timestamp
- BullMQ handles retry scheduling and persistence — survives server restarts
- Delivery logs expire after 7 days (configurable via `deliveryLogTtl`)
- `replay()` re-enqueues a DLQ entry for re-delivery without code changes

---

## Module Setup

### Synchronous (simple apps)

```typescript
// app.module.ts
import { Module } from '@nestjs/common';
import { WebhookSenderModule } from 'nestjs-webhook-sender';

@Module({
  imports: [
    WebhookSenderModule.register({
      redis: {
        host: 'localhost',
        port: 6379,
      },
      defaultSecret: 'your-global-signing-secret',  // optional fallback
      deliveryLogTtl: 604800,                        // 7 days in seconds
    }),
  ],
})
export class AppModule {}
```

### Asynchronous (with ConfigService)

```typescript
// app.module.ts
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { WebhookSenderModule } from 'nestjs-webhook-sender';

@Module({
  imports: [
    ConfigModule.forRoot(),
    WebhookSenderModule.registerAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        redis: {
          host: config.get('REDIS_HOST', 'localhost'),
          port: config.get<number>('REDIS_PORT', 6379),
          password: config.get('REDIS_PASSWORD'),
        },
        defaultSecret: config.get('WEBHOOK_SECRET'),
        deliveryLogTtl: 60 * 60 * 24 * 7, // 7 days
      }),
    }),
  ],
})
export class AppModule {}
```

### Module options reference

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `redis` | `RedisOptions` | required | ioredis connection options |
| `defaultSecret` | `string` | `undefined` | Fallback secret when `send()` omits `secret` |
| `deliveryLogTtl` | `number` | `604800` | Seconds before delivery logs expire in Redis |

---

## Sending Webhooks

Inject `WebhookSenderService` wherever you need to dispatch events:

```typescript
import { Injectable } from '@nestjs/common';
import { WebhookSenderService } from 'nestjs-webhook-sender';

@Injectable()
export class OrderService {
  constructor(private readonly webhooks: WebhookSenderService) {}

  async completeOrder(orderId: string, data: OrderData) {
    // ... save to DB ...

    const webhookId = await this.webhooks.send({
      url: 'https://customer.example.com/webhooks/orders',
      event: 'order.completed',
      payload: {
        orderId,
        status: 'completed',
        total: data.total,
        items: data.items,
      },
      secret: 'per-customer-secret',   // per-endpoint secret
      signingStyle: 'standard',        // 'standard' | 'stripe' | 'github'
    });

    console.log(`Webhook enqueued: ${webhookId}`);
  }
}
```

### `send()` options

| Option | Type | Required | Description |
|--------|------|----------|-------------|
| `url` | `string` | ✅ | Target endpoint URL |
| `payload` | `object` | ✅ | JSON-serializable body |
| `event` | `string` | optional | Event type string (e.g. `"order.created"`) |
| `secret` | `string` | optional | Per-endpoint HMAC secret (overrides `defaultSecret`) |
| `signingStyle` | `'standard' \| 'stripe' \| 'github'` | optional | Defaults to `'standard'` |
| `headers` | `Record<string, string>` | optional | Additional HTTP headers |

`send()` returns a `webhookId` (UUID) you can use to query delivery logs.

---

## Signing Styles

### Standard (default — Svix / Standard Webhooks spec)

Headers added to the outgoing request:

```
webhook-id: wh_01HXYZ...
webhook-timestamp: 1715000000
webhook-signature: v1,base64encodedhmac
```

Signature input: `"${webhookId}\n${timestamp}\n${rawBody}"`

Use this when building your own webhook system from scratch.

### Stripe-style

```typescript
await this.webhooks.send({
  url: 'https://example.com/webhooks',
  payload: { event: 'payment.success' },
  secret: 'whsec_...',
  signingStyle: 'stripe',
});
```

Headers added:

```
stripe-signature: t=1715000000,v1=base64encodedhmac
```

Use this when integrating with systems that expect Stripe-compatible webhook signatures.

### GitHub-style

```typescript
await this.webhooks.send({
  url: 'https://example.com/webhooks',
  payload: { ref: 'refs/heads/main' },
  secret: 'my-github-secret',
  signingStyle: 'github',
});
```

Headers added:

```
x-hub-signature-256: sha256=hexencodedhmac
```

Use this when integrating with GitHub Apps, GitHub Actions, or any system expecting GitHub-compatible signatures.

---

## Retry Schedule

Failed deliveries are retried automatically by BullMQ:

| Attempt | Delay | With ±20% jitter |
|---------|-------|-----------------|
| 1 | Immediate | — |
| 2 | 5 seconds | 4–6s |
| 3 | 5 minutes | 4–6 min |
| 4 | 30 minutes | 24–36 min |
| 5 | 2 hours | 96–144 min |
| 6 | 5 hours | 4–6 hr |

**What triggers a retry:**
- HTTP 5xx (server errors)
- HTTP 429 (rate limited)
- Network errors (ECONNREFUSED, ETIMEDOUT, etc.)

**What goes straight to DLQ (no retry):**
- HTTP 4xx (except 429) — indicates a permanent client-side issue
- HTTP 410 Gone — endpoint has been deleted

---

## Dead-Letter Queue (DLQ)

When all retry attempts are exhausted, or a non-retryable status is received, the job moves to the DLQ.

### View DLQ entries

```typescript
const entry = await this.webhooks.getDlqEntry(webhookId);
console.log(entry);
// {
//   webhookId: 'wh_01HXYZ...',
//   url: 'https://...',
//   payload: { ... },
//   reason: 'HTTP 404 Not Found',
//   failedAt: '2024-01-15T10:30:00.000Z'
// }
```

### Replay a DLQ entry

After fixing the issue on the consumer's side (e.g. they deployed a fix):

```typescript
await this.webhooks.replay(webhookId);
// Re-enqueues the webhook for fresh delivery — resets attempt count
```

`replay()` throws `NotFoundException` if the `webhookId` is not in the DLQ.

---

## Delivery Logs & Dashboard

Every delivery attempt (success or failure) is logged to Redis.

### List all attempts for a webhook

```typescript
const deliveries = await this.webhooks.listDeliveries(webhookId);
// Returns array of DeliveryAttempt:
// [
//   {
//     attemptNumber: 1,
//     status: 'failed',
//     statusCode: 503,
//     timestamp: '2024-01-15T10:00:00.000Z',
//     error: 'Service Unavailable'
//   },
//   {
//     attemptNumber: 2,
//     status: 'success',
//     statusCode: 200,
//     timestamp: '2024-01-15T10:05:00.000Z'
//   }
// ]
```

### Build a webhook dashboard

```typescript
// webhooks.controller.ts
@Controller('admin/webhooks')
@UseGuards(AdminGuard)
export class WebhookDashboardController {
  constructor(private readonly webhooks: WebhookSenderService) {}

  @Get(':id/deliveries')
  async getDeliveries(@Param('id') id: string) {
    return this.webhooks.listDeliveries(id);
  }

  @Post(':id/replay')
  async replay(@Param('id') id: string) {
    await this.webhooks.replay(id);
    return { message: 'Webhook re-enqueued for delivery' };
  }

  @Get(':id/dlq')
  async getDlqEntry(@Param('id') id: string) {
    return this.webhooks.getDlqEntry(id);
  }
}
```

---

## Verifying Signatures (Consumer Side)

On the receiving end, verify that the webhook came from your server:

### Standard style (built-in verifier)

```typescript
import { WebhookSigner } from 'nestjs-webhook-sender';

@Post('webhooks/orders')
async receiveOrder(@Req() req: Request, @Headers() headers: Record<string, string>) {
  const rawBody = JSON.stringify(req.body); // use raw body middleware for accuracy

  const isValid = WebhookSigner.verifyStandard({
    webhookId: headers['webhook-id'],
    timestamp: headers['webhook-timestamp'],
    signature: headers['webhook-signature'],
    rawBody,
    secret: process.env.WEBHOOK_SECRET,
  });

  if (!isValid) {
    throw new UnauthorizedException('Invalid webhook signature');
  }

  // Process the verified event
  const { event, payload } = req.body;
  // ...
}
```

### Stripe style (manual)

```typescript
import * as crypto from 'crypto';

function verifyStripe(payload: string, header: string, secret: string): boolean {
  const [tPart, v1Part] = header.split(',');
  const timestamp = tPart.replace('t=', '');
  const received = v1Part.replace('v1=', '');

  const hmac = crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${payload}`)
    .digest('base64');

  return crypto.timingSafeEqual(Buffer.from(hmac), Buffer.from(received));
}
```

### GitHub style (manual)

```typescript
import * as crypto from 'crypto';

function verifyGitHub(payload: string, header: string, secret: string): boolean {
  const expected = 'sha256=' + crypto
    .createHmac('sha256', secret)
    .update(payload)
    .digest('hex');

  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(header));
}
```

---

## Real-World Scenarios

### Scenario 1 — SaaS Order Notifications

A SaaS platform sends order lifecycle events to merchant webhooks. Each merchant has a unique secret.

```typescript
// merchants.service.ts
@Injectable()
export class MerchantsService {
  constructor(
    private readonly webhooks: WebhookSenderService,
    @InjectRepository(Merchant) private readonly repo: Repository<Merchant>,
  ) {}

  async notifyMerchant(merchantId: string, event: string, data: object) {
    const merchant = await this.repo.findOneOrFail({ where: { id: merchantId } });

    if (!merchant.webhookUrl || !merchant.webhookSecret) return;

    const webhookId = await this.webhooks.send({
      url: merchant.webhookUrl,
      event,
      payload: data,
      secret: merchant.webhookSecret,
      signingStyle: 'standard',
    });

    // Store webhookId on the order for later dashboard lookup
    return webhookId;
  }

  async onOrderCompleted(order: Order) {
    await this.notifyMerchant(order.merchantId, 'order.completed', {
      orderId: order.id,
      total: order.total,
      currency: order.currency,
      completedAt: new Date().toISOString(),
    });
  }
}
```

**Testing this scenario:**

```bash
# Start a local listener
npx --yes webhook-listener --port 4000

# Place an order in your app, then check delivery status in Redis:
redis-cli hgetall "webhook:delivery:logs:<webhookId>"
```

---

### Scenario 2 — CI/CD Pipeline Callbacks

A build system notifies external tools (Slack bots, deploy monitors) when pipelines complete.

```typescript
// pipeline.events.ts
@Injectable()
export class PipelineEventsService {
  constructor(private readonly webhooks: WebhookSenderService) {}

  async onPipelineComplete(pipeline: Pipeline) {
    const subscribers = await this.getSubscribers(pipeline.projectId);

    await Promise.allSettled(
      subscribers.map(sub =>
        this.webhooks.send({
          url: sub.callbackUrl,
          event: `pipeline.${pipeline.status}`,
          payload: {
            pipelineId: pipeline.id,
            project: pipeline.projectName,
            branch: pipeline.branch,
            commitSha: pipeline.commitSha,
            duration: pipeline.durationMs,
            status: pipeline.status,
            logs: pipeline.logsUrl,
          },
          secret: sub.secret,
          signingStyle: 'github',  // GitHub-style for compatibility with GitHub Apps
          headers: {
            'X-Pipeline-Event': `pipeline.${pipeline.status}`,
          },
        }),
      ),
    );
  }
}
```

**To test retry behavior locally:**

```typescript
// In tests, use nock to simulate a 503 then 200:
import * as nock from 'nock';

nock('https://callback.example.com')
  .post('/webhook')
  .reply(503)       // first attempt fails
  .post('/webhook')
  .reply(200);      // second attempt succeeds
```

---

### Scenario 3 — Multi-Tenant Event Bus

A multi-tenant platform dispatches events scoped to each tenant's configuration.

```typescript
// tenant-webhooks.service.ts
@Injectable()
export class TenantWebhookService {
  constructor(private readonly webhooks: WebhookSenderService) {}

  async dispatch(tenantId: string, event: string, payload: object) {
    const endpoints = await this.getTenantEndpoints(tenantId);

    const jobs = await Promise.allSettled(
      endpoints
        .filter(ep => ep.subscribedEvents.includes(event) || ep.subscribedEvents.includes('*'))
        .map(ep =>
          this.webhooks.send({
            url: ep.url,
            event,
            payload: { tenantId, ...payload },
            secret: ep.signingSecret,
            signingStyle: ep.signingStyle ?? 'standard',
          }),
        ),
    );

    const failed = jobs.filter(j => j.status === 'rejected');
    if (failed.length > 0) {
      this.logger.warn(`${failed.length}/${jobs.length} webhook enqueues failed`);
    }
  }
}
```

---

### Scenario 4 — Handling DLQ and Customer Complaints

A customer says "we never received the payment webhook". You can investigate and replay:

```typescript
// support.controller.ts
@Post('support/replay-webhook')
@UseGuards(SupportAgentGuard)
async replayWebhook(@Body() body: { webhookId: string }) {
  // 1. Check delivery history
  const deliveries = await this.webhooks.listDeliveries(body.webhookId);
  console.log('Delivery attempts:', deliveries);

  // 2. Check if it's in DLQ
  const dlqEntry = await this.webhooks.getDlqEntry(body.webhookId);
  if (!dlqEntry) {
    throw new BadRequestException('Webhook is not in DLQ — check delivery logs above');
  }

  // 3. Replay it
  await this.webhooks.replay(body.webhookId);
  return { message: `Webhook ${body.webhookId} re-queued for delivery` };
}
```

**Simulate this scenario:**

```bash
# Temporarily block the consumer endpoint in your test env
# Let retries exhaust → entry appears in DLQ
# Then call the replay endpoint

redis-cli keys "webhook:dlq:*"
redis-cli get "webhook:dlq:<webhookId>"
```

---

### Scenario 5 — Stripe-Compatible Webhooks for Your Platform

If you want your customers to verify your webhooks exactly like Stripe:

```typescript
// Send with stripe style
await this.webhooks.send({
  url: customer.webhookUrl,
  event: 'subscription.renewed',
  payload: { subscriptionId, renewedAt: new Date().toISOString() },
  secret: customer.webhookSecret,   // starts with 'whsec_' by convention
  signingStyle: 'stripe',
});
```

Your customer verifies it on their end:

```javascript
// Customer's Node.js receiver
const stripe = require('stripe');  // or manual implementation shown above
const event = stripe.webhooks.constructEvent(
  req.rawBody,
  req.headers['stripe-signature'],
  'whsec_your_secret_here'
);
```

Because you use the same Stripe signature algorithm, their existing Stripe SDK works as-is.

---

## Testing Guide

### Unit tests — Signer

```typescript
// webhook-sender.signer.spec.ts
import { WebhookSigner } from 'nestjs-webhook-sender';
import * as crypto from 'crypto';

describe('WebhookSigner', () => {
  const secret = 'test-secret-key';
  const payload = '{"event":"order.created"}';
  const webhookId = 'wh_test_123';
  const timestamp = '1715000000';

  it('standard style produces verifiable signature', () => {
    const sig = WebhookSigner.sign(webhookId, payload, secret, 'standard', timestamp);
    // sig looks like: "v1,base64string"
    expect(sig).toMatch(/^v1,/);
  });

  it('verifyStandard returns true for valid signature', () => {
    const sig = WebhookSigner.sign(webhookId, payload, secret, 'standard', timestamp);
    const isValid = WebhookSigner.verifyStandard({
      webhookId,
      timestamp,
      signature: sig,
      rawBody: payload,
      secret,
    });
    expect(isValid).toBe(true);
  });

  it('verifyStandard returns false for tampered payload', () => {
    const sig = WebhookSigner.sign(webhookId, payload, secret, 'standard', timestamp);
    const isValid = WebhookSigner.verifyStandard({
      webhookId,
      timestamp,
      signature: sig,
      rawBody: '{"event":"order.deleted"}',  // tampered!
      secret,
    });
    expect(isValid).toBe(false);
  });

  it('stripe style produces t= and v1= header', () => {
    const sig = WebhookSigner.sign(webhookId, payload, secret, 'stripe', timestamp);
    expect(sig).toContain('t=');
    expect(sig).toContain('v1=');
  });

  it('github style produces sha256= header', () => {
    const sig = WebhookSigner.sign(webhookId, payload, secret, 'github', timestamp);
    expect(sig).toMatch(/^sha256=/);
  });
});
```

Run:

```bash
cd nestjs-webhook-sender
npx jest webhook-sender.signer.spec.ts --verbose
```

---

### Unit tests — Processor with HTTP mocking (nock)

```typescript
// webhook-sender.processor.spec.ts
import * as nock from 'nock';
import { WebhookSenderProcessor } from 'nestjs-webhook-sender';

describe('WebhookSenderProcessor', () => {
  afterEach(() => nock.cleanAll());

  it('succeeds on HTTP 200', async () => {
    nock('https://example.com').post('/webhook').reply(200);

    await expect(processor.process(job200, dlqQueue)).resolves.not.toThrow();
  });

  it('retries on HTTP 503', async () => {
    nock('https://example.com').post('/webhook').reply(503);

    await expect(processor.process(job503, dlqQueue)).rejects.toThrow(
      'Webhook delivery failed with status 503'
    );
    // BullMQ will automatically retry based on the job's backoff settings
  });

  it('moves to DLQ immediately on HTTP 404', async () => {
    nock('https://example.com').post('/webhook').reply(404);

    const moveSpy = jest.spyOn(dlqQueue, 'add');
    await processor.process(job404, dlqQueue);

    expect(moveSpy).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ reason: expect.stringContaining('Non-retryable') }),
    );
  });

  it('retries on HTTP 429 (rate limited)', async () => {
    nock('https://example.com').post('/webhook').reply(429);

    await expect(processor.process(job429, dlqQueue)).rejects.toThrow(
      'Webhook delivery failed with status 429'
    );
  });
});
```

---

### Unit tests — Service (BullMQ mocked)

```typescript
// webhook-sender.service.spec.ts
jest.mock('bullmq');  // must be before imports

import { WebhookSenderService } from 'nestjs-webhook-sender';
import { NotFoundException } from '@nestjs/common';

describe('WebhookSenderService', () => {
  it('send() returns a webhookId', async () => {
    const id = await service.send({
      url: 'https://example.com/hook',
      payload: { event: 'test' },
    });
    expect(id).toMatch(/^wh_/);
  });

  it('listDeliveries() returns empty array when no attempts logged', async () => {
    const deliveries = await service.listDeliveries('wh_nonexistent');
    expect(deliveries).toEqual([]);
  });

  it('replay() throws NotFoundException when not in DLQ', async () => {
    await expect(service.replay('wh_not_in_dlq')).rejects.toThrow(NotFoundException);
  });
});
```

---

### Run all tests

```bash
cd nestjs-webhook-sender

# All tests
npx jest --verbose

# Watch mode during development
npx jest --watch

# Coverage report
npx jest --coverage
```

Expected output:

```
PASS  test/webhook-sender.signer.spec.ts    (20 tests)
PASS  test/webhook-sender.processor.spec.ts (19 tests)
PASS  test/webhook-sender.service.spec.ts   (18 tests)

Test Suites: 3 passed, 3 total
Tests:       57 passed, 57 total
```

---

### Redis CLI verification

After sending a webhook in a running app, inspect what's stored:

```bash
# View all delivery log keys
redis-cli keys "webhook:delivery:logs:*"

# View delivery attempts for a specific webhook
redis-cli lrange "webhook:delivery:logs:wh_01HXYZ" 0 -1

# View DLQ entries
redis-cli keys "webhook:dlq:*"

# Inspect a DLQ entry
redis-cli get "webhook:dlq:wh_01HXYZ"

# View BullMQ job queues
redis-cli keys "bull:webhooks-delivery:*"

# Monitor all Redis commands in real-time (useful for debugging)
redis-cli monitor
```

---

### End-to-end test with a local receiver

```typescript
// e2e/webhook-delivery.e2e-spec.ts
import * as express from 'express';
import { createServer } from 'http';

describe('E2E: Webhook Delivery', () => {
  let receiverServer: ReturnType<typeof createServer>;
  let received: any[] = [];

  beforeAll(done => {
    const app = express();
    app.use(express.json());
    app.post('/webhook', (req, res) => {
      received.push({ headers: req.headers, body: req.body });
      res.sendStatus(200);
    });
    receiverServer = app.listen(4567, done);
  });

  afterAll(done => receiverServer.close(done));

  it('delivers webhook to local receiver', async () => {
    await webhookService.send({
      url: 'http://localhost:4567/webhook',
      event: 'test.event',
      payload: { foo: 'bar' },
      secret: 'e2e-test-secret',
      signingStyle: 'standard',
    });

    // Wait for async delivery
    await new Promise(r => setTimeout(r, 500));

    expect(received).toHaveLength(1);
    expect(received[0].body).toMatchObject({ foo: 'bar' });
    expect(received[0].headers['webhook-id']).toBeDefined();
    expect(received[0].headers['webhook-signature']).toMatch(/^v1,/);
  });
});
```

---

## Troubleshooting

### `Error: Cannot find module 'bullmq'`

```bash
npm install bullmq
```

### `MaxRetriesPerRequestError: Reached the max retries per request limit`

BullMQ requires `maxRetriesPerRequest: null` in the Redis config. This is set automatically by the module. If you're providing your own Redis instance externally, make sure this option is set:

```typescript
const redis = new Redis({ host: 'localhost', maxRetriesPerRequest: null });
```

### Webhooks are not being delivered (worker not processing)

The module starts a BullMQ Worker automatically. Confirm it's running:

```bash
# Should show the worker's consumer group
redis-cli xinfo groups bull:webhooks-delivery:events
```

If the queue is empty, your `send()` call may have failed silently — wrap it in a try/catch:

```typescript
try {
  const id = await this.webhooks.send({ ... });
  console.log('Enqueued:', id);
} catch (err) {
  console.error('Failed to enqueue webhook:', err);
}
```

### All webhooks going to DLQ immediately

Check the HTTP status code of your target endpoint. If it returns 401, 403, or 404, those are non-retryable and go straight to DLQ. Fix the endpoint URL or authentication headers.

### Delivery logs not appearing in Redis

Check your `deliveryLogTtl` — it defaults to 7 days. If you set it to `0`, logs may not persist. Also confirm the processor is actually running by checking the Redis monitor output.

### Signature verification failing on consumer side

Make sure you're using the raw request body (not the parsed JSON object). Parsing and re-serializing JSON can change key order and whitespace, producing a different HMAC.

In Express:

```typescript
app.use('/webhooks', express.raw({ type: 'application/json' }));
```

In NestJS:

```typescript
// main.ts
app.use('/webhooks', (req, res, next) => {
  express.raw({ type: 'application/json' })(req, res, next);
});
```

---

## License

MIT © Saifuddin Tipu
