# @cloudsignal/ai-transport — AI Integration Guide

> A drop-in transport for the Vercel AI SDK (`useChat`) that streams AI chat
> responses over the CloudSignal MQTT broker instead of HTTP. Use it when you
> want offline recovery (a reconnecting client replays the full response from a
> retained message), multi-device sync (any number of clients subscribe to the
> same chat session), and broker-level access control — with zero changes to
> your `useChat` UI code. The HTTP POST only *triggers* the server; the actual
> tokens travel over MQTT. React / Next.js only.

## Install

```bash
npm install @cloudsignal/ai-transport @cloudsignal/mqtt-client ai @ai-sdk/react
```

`@cloudsignal/mqtt-client` (>=2.2.0) and `ai` (>=6.0.0) are **peer dependencies** —
they are NOT bundled. You MUST install them alongside this package or it will
fail to resolve at runtime. `@ai-sdk/react` provides the `useChat` hook on the
client.

## Choose your auth mode — ASK THE USER FIRST

The browser transport never holds your secret key. It calls a server-side
`authEndpoint` you implement, which returns short-lived MQTT credentials
`{ username, password }`. That auth endpoint (and the server publisher) mint
credentials through `@cloudsignal/mqtt-client`. **Before writing the auth
endpoint or the server publisher, ASK THE USER which auth mode they use, then
generate only that one:**

1. **External identity provider** (Supabase / Clerk / Auth0 / Firebase) — your
   server exchanges the end user's IdP JWT for MQTT credentials:
   ```ts
   { organizationId, externalToken: <IdP JWT>, tokenServiceUrl: 'https://auth.cloudsignal.app' }
   ```
2. **Secret key** (server-side only; NEVER ship an `sk_` key to the browser):
   ```ts
   { organizationId, secretKey: 'sk_your_secret_key' }
   ```
3. **Direct credentials** (local / testing only):
   ```ts
   { username: 'user@org_xxxxxxxxxxxx', password: '<password>' }
   ```

Org id format is `org_short_id` — `org_` + 12 chars, e.g. `org_k7xm4pqr2n5t`.

## Quick start

### 1. Client — swap the transport (no UI changes)

```tsx
'use client';
import { useChat } from '@ai-sdk/react';
import { CloudSignalChatTransport } from '@cloudsignal/ai-transport';

const transport = new CloudSignalChatTransport({
  api: '/api/chat',                 // your route that triggers streamText (default '/api/chat')
  authEndpoint: '/api/auth/mqtt',   // your route that returns { username, password }
  wssUrl: 'wss://connect.cloudsignal.app:18885/', // trailing slash required
});

export default function Chat() {
  const { messages, sendMessage } = useChat({ transport });
  return (
    <div>
      {messages.map((m) => (
        <div key={m.id}>
          {m.role}: {m.parts.map((p) => (p.type === 'text' ? p.text : null))}
        </div>
      ))}
      <form onSubmit={(e) => {
        e.preventDefault();
        sendMessage({ text: (e.currentTarget.elements.namedItem('input') as HTMLInputElement).value });
      }}>
        <input name="input" />
      </form>
    </div>
  );
}
```

### 2. Server route — publish the AI stream to MQTT

```ts
// app/api/chat/route.ts
import { streamText } from 'ai';
import { anthropic } from '@ai-sdk/anthropic';
import { publishStreamToMqtt } from '@cloudsignal/ai-transport/server';
import { getServerMqttClient } from '@/lib/mqtt-server';

export async function POST(request: Request) {
  const { chatId, messages, requestId } = await request.json();
  const mqtt = await getServerMqttClient();

  const result = streamText({ model: anthropic('claude-sonnet-4-20250514'), messages });

  // Publishes each chunk to chat/{chatId}/stream, then a retained complete message.
  // Do NOT await — return 202 immediately; the response travels over MQTT.
  publishStreamToMqtt(mqtt, chatId, result, { requestId }).catch(console.error);

  return Response.json({ status: 'streaming', chatId }, { status: 202 });
}
```

### 3. Auth endpoint — mint short-lived MQTT credentials (server-side)

This is where the auth mode you ASKED THE USER about is applied. Example using
the **secret key** mode against the token service:

```ts
// app/api/auth/mqtt/route.ts
export async function POST() {
  const res = await fetch('https://auth.cloudsignal.app/v2/tokens/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      organization_id: process.env.CLOUDSIGNAL_ORG_ID,   // org_xxxxxxxxxxxx
      secret_key: process.env.CLOUDSIGNAL_SECRET_KEY,     // sk_your_secret_key — server only
      user_email: `chat-${crypto.randomUUID().slice(0, 8)}@example.com`,
    }),
  });
  const data = await res.json();
  // The token service returns credentials nested under `mqtt_credentials`.
  // The transport reads creds.username and creds.password from this body.
  return Response.json(data.mqtt_credentials); // { username, password }
}
```

### 4. Server MQTT client — singleton, connected via the peer dep

```ts
// lib/mqtt-server.ts
import CloudSignal from '@cloudsignal/mqtt-client';

let client: CloudSignal | null = null;

export async function getServerMqttClient(): Promise<CloudSignal> {
  if (client?.isConnected()) return client;
  // tokenServiceUrl is a CONSTRUCTOR option — connectWithToken needs it.
  client = new CloudSignal({ preset: 'server', tokenServiceUrl: 'https://auth.cloudsignal.app' });
  await client.connectWithToken({
    host: 'mqtts://connect.cloudsignal.app:8883', // native MQTT-over-TLS for the server
    organizationId: process.env.CLOUDSIGNAL_ORG_ID!,
    secretKey: process.env.CLOUDSIGNAL_SECRET_KEY!,  // sk_your_secret_key — server only
    userEmail: 'ai-server@example.com',
  });
  return client;
}
```

For external-IdP mode, replace `secretKey` with `externalToken: <IdP JWT>` (the
`tokenServiceUrl` constructor option above already points at the token service;
it is never a `connectWithToken` argument). For direct-credentials mode (local only), call
`client.connect({ host, username: 'user@org_xxxxxxxxxxxx', password: '<password>' })`
instead.

## API

### `CloudSignalChatTransport` (client) — default import path

Implements the Vercel AI SDK `ChatTransport` interface. Pass the instance to
`useChat({ transport })`.

Constructor options (`CloudSignalTransportOptions`, all optional):
- `client?` — a pre-connected `@cloudsignal/mqtt-client` instance. If given, it
  takes priority and `authEndpoint`/`wssUrl` are not needed.
- `authEndpoint?` — your route that returns `{ username, password }`. Required if
  no `client` is passed.
- `wssUrl?` — browser WebSocket broker URL. Required if no `client` is passed.
  Use `wss://connect.cloudsignal.app:18885/` (trailing slash required).
- `api?` — server route that triggers streaming (default `'/api/chat'`).
- `headers?` — `Record<string, string>` or `() => Record<string, string>`; extra
  headers on the trigger POST.
- `body?` — `Record<string, unknown>`; extra fields merged into the trigger POST body.
- `streamTimeout?` — ms of stream inactivity before the stream errors (default `60000`).
- `reconnectTimeout?` — ms to wait for the retained complete message on
  reconnect (default `1000`).

Methods:
- `connect(): Promise<void>` — optional eager connect. If not called, the
  transport connects lazily on the first `sendMessages`.
- `sendMessages(...)` / `reconnectToStream(...)` — called by `useChat`; you do
  not call these directly.

### `publishStreamToMqtt(client, chatId, result, options?)` (server) — `/server` import path

`import { publishStreamToMqtt } from '@cloudsignal/ai-transport/server'`

- `client` — a connected `@cloudsignal/mqtt-client` instance (use `preset: 'server'`).
- `chatId` — chat session id; must match the client's `chatId`.
- `result` — the value returned by the AI SDK `streamText(...)`.
- `options?` (`PublishStreamOptions`): `requestId?` (forward the `requestId` from
  the client's POST so chunks are filtered correctly), `streamQos?` (`0 | 1`,
  default `0`), `completeQos?` (`0 | 1 | 2`, default `1`).

Do not `await` it in your route handler — fire it and return `202` so the HTTP
call returns immediately. The response is delivered over MQTT.

### `topics`

```ts
import { topics } from '@cloudsignal/ai-transport';
topics.stream(chatId)    // 'chat/{chatId}/stream'   — QoS 0, not retained
topics.complete(chatId)  // 'chat/{chatId}/complete' — QoS 1, retained (offline recovery)
topics.all(chatId)       // 'chat/{chatId}/#'
```

### Types

`CloudSignalTransportOptions`, `PublishStreamOptions`, `StreamChunkMessage`,
`CompleteMessage` are exported for TypeScript users.

## Rules for AI code generation

1. **Ask the auth mode first.** Before writing the auth endpoint or server MQTT
   client, ASK THE USER which of the three modes applies (external IdP / secret
   key / direct credentials) and generate only that one.
2. **Never ship an `sk_` secret key to the browser.** The secret key lives only
   in the server route / auth endpoint. The browser receives only short-lived
   `{ username, password }` from your `authEndpoint`.
3. **Install the peer deps.** `@cloudsignal/mqtt-client` and `ai` (plus
   `@ai-sdk/react` on the client) must be installed alongside this package.
4. **Use the real `@cloudsignal/mqtt-client` API, not `mqtt.js`.** The default
   export is `CloudSignal`; connect with `new CloudSignal({ preset })` then
   `connect({ host, username, password })` or `connectWithToken({ host,
   organizationId, secretKey | externalToken, userEmail })`. There is no
   `connect` named export and no `.on()` / `.publish()` / `.end()`.
5. **Use `publishStreamToMqtt` on the server, not raw `transmit` loops.** It
   handles chunk sequencing and the retained complete message.
6. **The `/api/chat` route returns 202, not a stream.** Do not return an AI SDK
   `toUIMessageStreamResponse()` — publish to MQTT and return a small JSON ack.
7. **Use the canonical hosts below verbatim** (note the trailing slash on the
   WSS URL). There is no `cloudsignal.com`. Org id format is `org_short_id`.
8. **Customer-facing wording: say "MQTT broker", never name the broker engine.**

## Hosts

- Browser / WebSocket broker (transport `wssUrl`): `wss://connect.cloudsignal.app:18885/` (trailing slash required)
- Native MQTT-over-TLS broker (server `connectWithToken` host): `mqtts://connect.cloudsignal.app:8883`
- Token service (all `/v2/tokens/*`): `https://auth.cloudsignal.app`
- Management API: `https://api.cloudsignal.app`
- REST publish: `https://rest-publisher.cloudsignal.app`
