import { maxJsonBytes } from '@braidwall/shared';
import { fail, RequestError } from './core.ts';

async function consume(message: Request | Response, limit: number, append: (chunk: Uint8Array) => void) {
  if (Number(message.headers.get('content-length')) > limit) fail(413, 'Body too large');
  if (message.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    fail(415, 'JSON body required');
  }
  const reader = message.body?.getReader();
  if (!reader) fail(400, 'JSON object required');
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel();
        fail(413, 'Body too large');
      }
      append(value);
    }
  } catch (e) {
    if (e instanceof RequestError) throw e;
    fail(400, 'Invalid UTF-8 JSON');
  }
}

// Signed deliveries must reach the verifier byte-for-byte, including the BOM,
// whitespace and any non-canonical JSON encoding. Never decode and reserialize.
export async function signedBody(request: Request, limit: number) {
  const chunks: Uint8Array[] = [];
  await consume(request, limit, chunk => chunks.push(chunk));
  return Buffer.concat(chunks);
}

export async function jsonBody(message: Request | Response, limit = maxJsonBytes): Promise<Record<string, unknown>> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '';
  let body: unknown;
  try {
    await consume(message, limit, chunk => { text += decoder.decode(chunk, { stream: true }); });
    body = JSON.parse(text + decoder.decode());
  } catch (e) {
    if (e instanceof RequestError) throw e;
    fail(400, 'Invalid UTF-8 JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'JSON object required');
  return body as Record<string, unknown>;
}
