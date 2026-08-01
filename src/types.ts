/**
 * MQTT message wrapping a single UIMessageChunk from the AI SDK stream.
 * Published by the server, consumed by CloudSignalChatTransport on the client.
 */
export interface StreamChunkMessage {
  /** Sequence number for ordering verification */
  seq: number;
  /** Request ID — filters interleaved streams from rapid messages (EC-6) */
  requestId: string;
  /** The serialized UIMessageChunk — forwarded as-is from the AI SDK stream */
  chunk: Record<string, unknown>;
}

/**
 * Complete response stored as a retained MQTT message for offline recovery.
 * When a client reconnects after missing the live stream, the broker delivers
 * this retained message immediately, allowing the transport to reconstruct
 * the full assistant response.
 */
export interface CompleteMessage {
  /** Chat ID — validated against request to prevent stale message confusion (EC-3) */
  chatId: string;
  /** Full response text */
  content: string;
  /** AI SDK finish reason (e.g. 'stop', 'length', 'tool-calls') */
  finishReason?: string;
  /** Token usage stats (shape depends on AI SDK version) */
  usage?: Record<string, unknown>;
  /** Unix timestamp (ms) when the response completed */
  timestamp: number;
}

/**
 * Constructor options for CloudSignalChatTransport.
 *
 * Two modes:
 * 1. Pass a pre-connected `client` — transport uses it directly.
 * 2. Pass `authEndpoint` + `wssUrl` — transport fetches credentials and connects lazily.
 */
export interface CloudSignalTransportOptions {
  /** Pre-connected CloudSignalClient instance (takes priority over authEndpoint) */
  client?: import('@cloudsignal/mqtt-client').default;
  /** API endpoint that returns MQTT credentials (called if no client provided) */
  authEndpoint?: string;
  /** WSS URL for browser MQTT connection (required if no client provided) */
  wssUrl?: string;
  /** API endpoint that triggers server-side AI streaming (default: '/api/chat') */
  api?: string;
  /** Extra headers for the API trigger request */
  headers?: Record<string, string> | (() => Record<string, string>);
  /** Extra body fields for the API trigger request */
  body?: Record<string, unknown>;
  /** Timeout (ms) for stream inactivity — closes stream if no chunk arrives (EC-1, default: 60000) */
  streamTimeout?: number;
  /** Timeout (ms) for reconnectToStream retained message check (EC-8, default: 1000) */
  reconnectTimeout?: number;
}

/**
 * Options for the server-side publishStreamToMqtt helper.
 */
export interface PublishStreamOptions {
  /** QoS for stream chunks (default: 0 — disposable, complete message has full text) */
  streamQos?: 0 | 1;
  /** QoS for complete retained message (default: 1 — must be delivered) */
  completeQos?: 0 | 1 | 2;
  /** Request ID for chunk filtering — passed from the client's HTTP POST (EC-6) */
  requestId?: string;
}
