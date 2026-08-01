import type {
  ChatTransport,
  UIMessage,
  UIMessageChunk,
  ChatRequestOptions,
} from 'ai';
import CloudSignalClient from '@cloudsignal/mqtt-client';
import { topics } from './topics';
import type {
  StreamChunkMessage,
  CompleteMessage,
  CloudSignalTransportOptions,
} from './types';

export class CloudSignalChatTransport<
  UI_MESSAGE extends UIMessage = UIMessage,
> implements ChatTransport<UI_MESSAGE>
{
  private client: CloudSignalClient | null;
  private readonly api: string;
  private readonly authEndpoint?: string;
  private readonly wssUrl?: string;
  private readonly extraHeaders?:
    | Record<string, string>
    | (() => Record<string, string>);
  private readonly extraBody?: Record<string, unknown>;
  private readonly streamTimeout: number;
  private readonly reconnectTimeout: number;
  private connectPromise: Promise<CloudSignalClient> | null = null;

  constructor(options: CloudSignalTransportOptions = {}) {
    this.client = options.client ?? null;
    this.api = options.api ?? '/api/chat';
    this.authEndpoint = options.authEndpoint;
    this.wssUrl = options.wssUrl;
    this.extraHeaders = options.headers;
    this.extraBody = options.body;
    this.streamTimeout = options.streamTimeout ?? 60_000;
    this.reconnectTimeout = options.reconnectTimeout ?? 1000;
  }

  /**
   * Eagerly connect to MQTT. Optional — if not called, connects lazily
   * on the first sendMessages() call.
   */
  async connect(): Promise<void> {
    await this.ensureConnected();
  }

  private async ensureConnected(): Promise<CloudSignalClient> {
    if (this.client?.isConnected()) return this.client;
    if (this.connectPromise) return this.connectPromise;

    // If client exists but isn't connected, it may be reconnecting — return it
    if (this.client) return this.client;

    if (!this.authEndpoint || !this.wssUrl) {
      throw new Error(
        'CloudSignalChatTransport: provide either a connected client, or authEndpoint + wssUrl',
      );
    }

    this.connectPromise = this.createConnection();
    try {
      this.client = await this.connectPromise;
      return this.client;
    } finally {
      this.connectPromise = null;
    }
  }

  private async createConnection(): Promise<CloudSignalClient> {
    const res = await fetch(this.authEndpoint!, { method: 'POST' });
    if (!res.ok) throw new Error('Failed to fetch MQTT credentials');
    const creds = await res.json();

    const client = new CloudSignalClient({ preset: 'desktop' });
    await client.connect({
      host: this.wssUrl!,
      username: creds.username,
      password: creds.password,
    });
    return client;
  }

  async sendMessages(
    options: {
      trigger: 'submit-message' | 'regenerate-message';
      chatId: string;
      messageId: string | undefined;
      messages: UI_MESSAGE[];
      abortSignal: AbortSignal | undefined;
    } & ChatRequestOptions,
  ): Promise<ReadableStream<UIMessageChunk>> {
    const { chatId, messages, abortSignal, trigger, messageId } = options;
    const client = await this.ensureConnected();

    // Generate unique request ID for chunk filtering (EC-6)
    const requestId = `req_${crypto.randomUUID().slice(0, 12)}`;

    // 1. Subscribe BEFORE triggering server — prevents missing early tokens
    await client.subscribe(topics.stream(chatId), { qos: 0 });
    await client.subscribe(topics.complete(chatId), { qos: 1 });

    // 2. Create ReadableStream fed by MQTT messages
    let messageHandler: ((topic: string, message: string) => void) | null =
      null;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const resetTimeout = (
      controller: ReadableStreamDefaultController<UIMessageChunk>,
    ) => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      timeoutTimer = setTimeout(() => {
        // EC-1: No chunk received within timeout — server may have crashed
        cleanup();
        controller.error(
          new Error(
            `Stream timeout: no data received for ${this.streamTimeout}ms`,
          ),
        );
      }, this.streamTimeout);
    };

    const stream = new ReadableStream<UIMessageChunk>({
      start: (controller) => {
        messageHandler = (topic: string, raw: string) => {
          if (topic !== topics.stream(chatId)) return;

          try {
            const data = JSON.parse(raw) as StreamChunkMessage;

            // EC-6: Filter by requestId to prevent interleaved stream confusion
            if (data.requestId !== requestId) return;

            const chunk = data.chunk as unknown as UIMessageChunk;
            controller.enqueue(chunk);

            // Reset inactivity timeout on each chunk (EC-1)
            resetTimeout(controller);

            // Close stream when AI SDK signals completion
            if (chunk.type === 'finish') {
              cleanup();
              controller.close();
            }
          } catch {
            // Ignore malformed messages
          }
        };

        client.onMessage(messageHandler);

        // Start initial timeout (EC-1)
        resetTimeout(controller);

        // Handle abort signal
        abortSignal?.addEventListener('abort', () => {
          cleanup();
          controller.close();
        });
      },
      cancel: () => {
        cleanup();
      },
    });

    const cleanup = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (messageHandler) {
        client.offMessage(messageHandler);
        messageHandler = null;
      }
      // EC-5: Unsubscribe from stream topic to prevent handler accumulation
      client.unsubscribe(topics.stream(chatId)).catch(() => {});
      // Note: complete topic stays subscribed for reconnectToStream
    };

    // 3. Trigger server-side AI streaming via HTTP POST
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(typeof this.extraHeaders === 'function'
        ? this.extraHeaders()
        : this.extraHeaders),
      ...(options.headers instanceof Headers
        ? Object.fromEntries(Array.from(options.headers as unknown as Iterable<[string, string]>))
        : options.headers),
    };

    // EC-2: Await HTTP response — if server errors, close stream immediately
    try {
      const response = await fetch(this.api, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          chatId,
          messages,
          trigger,
          messageId,
          requestId,
          ...this.extraBody,
          ...options.body,
        }),
        signal: abortSignal,
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        cleanup();
        throw new Error(
          (errorData as Record<string, string>).error ||
            `Server error: ${response.status}`,
        );
      }
    } catch (err) {
      cleanup();
      throw err;
    }

    return stream;
  }

  async reconnectToStream(
    options: { chatId: string } & ChatRequestOptions,
  ): Promise<ReadableStream<UIMessageChunk> | null> {
    const { chatId } = options;
    const client = await this.ensureConnected();

    return new Promise<ReadableStream<UIMessageChunk> | null>((resolve) => {
      let resolved = false;

      const handler = (topic: string, raw: string) => {
        if (resolved) return;
        if (topic !== topics.complete(chatId)) return;

        try {
          const data = JSON.parse(raw) as CompleteMessage;

          // EC-3: Validate chatId to prevent stale retained message confusion
          if (data.chatId !== chatId) return;

          resolved = true;
          client.offMessage(handler);
          resolve(this.buildRecoveryStream(data));
        } catch {
          // Ignore malformed messages, keep waiting
        }
      };

      client.onMessage(handler);
      // Await subscribe to ensure SUBACK before starting timeout (EC-8)
      client.subscribe(topics.complete(chatId), { qos: 1 });

      // Retained messages are delivered immediately after SUBACK.
      // Timeout is configurable (EC-8, default: 1000ms).
      setTimeout(() => {
        if (!resolved) {
          resolved = true;
          client.offMessage(handler);
          resolve(null);
        }
      }, this.reconnectTimeout);
    });
  }

  /**
   * Build a ReadableStream from a retained complete message (offline recovery).
   * Emits the full response as UIMessageChunks so useChat renders it correctly.
   */
  private buildRecoveryStream(
    complete: CompleteMessage,
  ): ReadableStream<UIMessageChunk> {
    const partId = `recovered-${Date.now()}`;

    return new ReadableStream<UIMessageChunk>({
      start(controller) {
        controller.enqueue({ type: 'start' } as UIMessageChunk);
        controller.enqueue({ type: 'start-step' } as UIMessageChunk);
        controller.enqueue({
          type: 'text-start',
          id: partId,
        } as UIMessageChunk);
        controller.enqueue({
          type: 'text-delta',
          delta: complete.content,
          id: partId,
        } as UIMessageChunk);
        controller.enqueue({
          type: 'text-end',
          id: partId,
        } as UIMessageChunk);
        controller.enqueue({ type: 'finish-step' } as UIMessageChunk);
        controller.enqueue({
          type: 'finish',
          finishReason: complete.finishReason ?? 'stop',
        } as UIMessageChunk);
        controller.close();
      },
    });
  }
}
