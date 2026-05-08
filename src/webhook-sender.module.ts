import { DynamicModule, Module, Provider } from '@nestjs/common';
import Redis from 'ioredis';
import { WEBHOOK_SENDER_OPTIONS, WEBHOOK_SENDER_REDIS } from './webhook-sender.constants';
import {
  WebhookSenderModuleAsyncOptions,
  WebhookSenderModuleOptions,
} from './webhook-sender.interfaces';
import { WebhookSenderProcessor } from './webhook-sender.processor';
import { WebhookSenderService } from './webhook-sender.service';
import { WebhookSenderSigner } from './webhook-sender.signer';

@Module({})
export class WebhookSenderModule {
  /**
   * Synchronous registration.
   *
   * @example
   * WebhookSenderModule.register({
   *   redis: { host: 'localhost', port: 6379 },
   *   delivery: { maxAttempts: 6, timeoutMs: 10_000 },
   *   signing: { style: 'standard' },
   *   dlq: { enabled: true },
   * })
   */
  static register(options: WebhookSenderModuleOptions): DynamicModule {
    const optionsProvider: Provider = {
      provide: WEBHOOK_SENDER_OPTIONS,
      useValue: options,
    };

    const redisProvider: Provider = {
      provide: WEBHOOK_SENDER_REDIS,
      useFactory: () => WebhookSenderModule.createRedis(options),
    };

    return {
      module: WebhookSenderModule,
      providers: [
        optionsProvider,
        redisProvider,
        WebhookSenderSigner,
        WebhookSenderProcessor,
        WebhookSenderService,
      ],
      exports: [WebhookSenderService],
    };
  }

  /**
   * Asynchronous registration — use with ConfigService.
   *
   * @example
   * WebhookSenderModule.registerAsync({
   *   imports: [ConfigModule],
   *   useFactory: (config: ConfigService) => ({
   *     redis: { url: config.get('REDIS_URL') },
   *     delivery: { maxAttempts: 6 },
   *   }),
   *   inject: [ConfigService],
   * })
   */
  static registerAsync(options: WebhookSenderModuleAsyncOptions): DynamicModule {
    const optionsProvider: Provider = {
      provide: WEBHOOK_SENDER_OPTIONS,
      useFactory: options.useFactory,
      inject: (options.inject as never[]) ?? [],
    };

    const redisProvider: Provider = {
      provide: WEBHOOK_SENDER_REDIS,
      useFactory: (moduleOptions: WebhookSenderModuleOptions) =>
        WebhookSenderModule.createRedis(moduleOptions),
      inject: [WEBHOOK_SENDER_OPTIONS],
    };

    return {
      module: WebhookSenderModule,
      imports: options.imports ?? [],
      providers: [
        optionsProvider,
        redisProvider,
        WebhookSenderSigner,
        WebhookSenderProcessor,
        WebhookSenderService,
      ],
      exports: [WebhookSenderService],
    };
  }

  private static createRedis(options: WebhookSenderModuleOptions): Redis {
    const { redis } = options;
    if (redis.url) return new Redis(redis.url);
    return new Redis({
      host: redis.host ?? 'localhost',
      port: redis.port ?? 6379,
      password: redis.password,
      db: redis.db ?? 0,
      maxRetriesPerRequest: null, // Required by BullMQ
    });
  }
}
