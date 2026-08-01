import type CloudSignalClient from '@cloudsignal/mqtt-client';
import { topics } from './topics';
import type {
  StreamChunkMessage,
  CompleteMessage,
  PublishStreamOptions,
} from './types';

/**
 * Minimal interface for the streamText() return value.
 * Only the methods we actually use, to avoid importing the full AI SDK on the server.
 */
interface StreamTextResult {
  toUIMessageStream(options?: Record<string, unknown>): ReadableStream<unknown>;
  text: PromiseLike<string>;
  usage: PromiseLike<Record<string, unknown>>;
  finishReason: PromiseLike<string>;
}

/**
 * Publish an AI SDK streamText result to MQTT topics.
 *
 * Each UIMessageChunk from the stream is published to the stream topic (QoS 0).
 * After the stream completes, the full response is published as a retained
 * message to the complete topic (QoS 1) for offline recovery.
 *
 * @param client - Connected CloudSignalClient (use preset: 'server')
 * @param chatId - Chat session ID (must match client subscription)
 * @param result - Return value of AI SDK streamText()
 * @param options - QoS overrides
 */
export async function publishStreamToMqtt(
  client: CloudSignalClient,
  chatId: string,
  result: StreamTextResult,
  options: PublishStreamOptions = {},
): Promise<void> {
  const { streamQos = 0, completeQos = 1, requestId = 'unknown' } = options;
  const streamTopic = topics.stream(chatId);
  const completeTopic = topics.complete(chatId);

  let seq = 0;

  // Iterate the UIMessageChunk stream and publish each chunk to MQTT
  const uiStream = result.toUIMessageStream();
  const reader = uiStream.getReader();

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      const msg: StreamChunkMessage = {
        seq: seq++,
        requestId, // EC-6: Client filters by this to prevent interleaved stream confusion
        chunk: value as Record<string, unknown>,
      };

      await client.transmit(streamTopic, msg, { qos: streamQos });
    }
  } finally {
    reader.releaseLock();
  }

  // Publish complete response as retained message for offline recovery
  const [fullText, usage, finishReason] = await Promise.all([
    result.text,
    result.usage,
    result.finishReason,
  ]);

  const completeMsg: CompleteMessage = {
    chatId, // EC-3: Client validates this to prevent stale retained message confusion
    content: fullText,
    finishReason,
    usage,
    timestamp: Date.now(),
  };

  await client.transmit(completeTopic, completeMsg, {
    qos: completeQos,
    retain: true,
  });
}
