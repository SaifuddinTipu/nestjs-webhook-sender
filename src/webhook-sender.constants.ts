export const WEBHOOK_SENDER_OPTIONS = 'WEBHOOK_SENDER_OPTIONS';
export const WEBHOOK_SENDER_REDIS = 'WEBHOOK_SENDER_REDIS';

export const WEBHOOK_QUEUE_NAME = 'webhook-sender:queue';
export const WEBHOOK_DLQ_NAME = 'webhook-sender:dlq';
export const WEBHOOK_DELIVERY_KEY_PREFIX = 'webhook:delivery';
export const WEBHOOK_DLQ_KEY_PREFIX = 'webhook:dlq';

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_ATTEMPTS = 6;
export const DEFAULT_INITIAL_DELAY_MS = 5_000;
export const DEFAULT_JITTER = true;

// Svix-inspired retry delays in ms
export const RETRY_DELAYS_MS = [
  0,           // attempt 1 — immediate
  5_000,       // attempt 2 — 5s
  300_000,     // attempt 3 — 5min
  1_800_000,   // attempt 4 — 30min
  7_200_000,   // attempt 5 — 2hr
  18_000_000,  // attempt 6 — 5hr
];

// HTTP status codes that should NOT be retried
export const NON_RETRYABLE_STATUSES = new Set([400, 401, 403, 404, 405, 410]);

// 410 Gone — endpoint is permanently disabled, go straight to DLQ
export const ENDPOINT_DISABLED_STATUS = 410;

export const DELIVERY_LOG_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
