# Reddit Post — nestjs-webhook-sender

## Subreddits to post in:
- r/node
- r/typescript
- r/webdev
- r/NestJS (if available, otherwise r/node)

---

## Title:
**I built an open-source NestJS module for reliable webhook delivery — HMAC signing, BullMQ retries, dead-letter queue, and delivery logs**

---

## Body:

Every SaaS app eventually needs to send webhooks. Every team eventually learns that "just POST it" isn't enough.

The silent failures are the worst part — your endpoint fires, gets a 503, and disappears. No retry. No log. No way to tell a customer what happened.

I built **nestjs-webhook-sender** to fix this properly.

**What it does:**

- Queues webhooks via BullMQ (non-blocking, survives restarts)
- Signs payloads with HMAC-SHA256 in three styles: Standard Webhooks spec, Stripe-style, or GitHub-style
- Retries automatically on 5xx/429/network errors with a Svix-inspired schedule: immediate → 5s → 5min → 30min → 2hr → 5hr (±20% jitter to avoid thundering herd)
- Routes 4xx responses straight to a dead-letter queue — no point retrying a 404
- Logs every delivery attempt (status, HTTP code, duration) to Redis with 7-day TTL
- Lets you `replay()` any dead-lettered webhook after the customer fixes their endpoint

**Setup is 5 lines:**

```typescript
WebhookSenderModule.register({
  redis: { host: 'localhost', port: 6379 },
})
```

Then anywhere in your app:

```typescript
const webhookId = await this.webhooks.send({
  url: customer.webhookUrl,
  event: 'order.completed',
  payload: { orderId, total },
  secret: customer.webhookSecret,
  signingStyle: 'standard',
});
```

**The thing I'm most proud of:** the smart retry routing. 5xx and 429 retry (transient). 4xx goes straight to DLQ (permanent). 410 Gone goes to DLQ immediately because the endpoint was intentionally disabled. This one detail saves a ton of wasted retries in production.

Ships with 57 tests across 3 suites (signer, processor with nock HTTP mocking, service with BullMQ mocked).

**npm:** https://www.npmjs.com/package/nestjs-webhook-sender  
**GitHub:** https://github.com/SaifuddinTipu/nestjs-webhook-sender

Happy to answer questions or take feedback. Still early — actively maintaining it.
