/**
 * MQTT topic paths for AI chat sessions.
 *
 * Topic structure:
 *   chat/{chatId}/stream    — UIMessageChunk stream (QoS 0, not retained)
 *   chat/{chatId}/complete  — Full response (QoS 1, retained for offline recovery)
 *
 * ACL rule needed: topic pattern `chat/#`, access: publish + subscribe
 */
export const topics = {
  /** UIMessageChunk stream — server publishes, client subscribes (QoS 0, not retained) */
  stream: (chatId: string) => `chat/${chatId}/stream`,
  /** Complete response — server publishes retained, client reads on reconnect (QoS 1, retained) */
  complete: (chatId: string) => `chat/${chatId}/complete`,
  /** Wildcard — subscribe to all topics for a session */
  all: (chatId: string) => `chat/${chatId}/#`,
} as const;
