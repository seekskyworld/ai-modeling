/** Full image-tool authentication races use only isolated state and constructed sessions. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { rm } from 'node:fs/promises';
import { fixture } from './helpers.ts';
import { callTool, toolRegistry } from '../cli/commands.ts';
import { StudioClient } from '../studio/api/client.ts';
import { StudioGateway } from '../studio/api/gateway.ts';
import { MemoryCredentials, accountReference } from '../studio/auth/credentials.ts';
import { MemoryLinks } from '../studio/auth/artifact-links.ts';
import { object } from '../studio/contracts/errors.ts';

const subject = 'controlled-full-image-subject';
const account = accountReference(subject);
const token = (seconds: number) =>
  `eyJ0eXAiOiJKV1QifQ.${Buffer.from(JSON.stringify({ sub: subject, exp: Date.now() / 1000 + seconds })).toString('base64url')}.controlled`;
const session = (seconds: number) => ({
  accountRef: account,
  cookie: 'controlled-full-image-cookie',
  bearer: token(seconds),
  deviceId: 'controlled-full-image-device',
  importedAt: '2026-11-28T00:00:00Z',
});
const input = {
  prompt: 'A single mint green toy cube on white.',
  model: 'midjourney',
  request_id: 'controlled-full-image-request',
};

test('full Midjourney tool refreshes its session and submits through REST without Canvas microservices', async () => {
  const f = await fixture();
  const store = new MemoryCredentials(session(-30));
  const routes: string[] = [];
  const client = new StudioClient(store, async (url, init) => {
    const route = new URL(url).pathname;
    routes.push(route);
    if (route.includes('/whoami')) return Response.json({ tokenized: token(3600) });
    if (route.endsWith('/payment'))
      return Response.json({ code: 0, data: { wallet: { total_credit: 100 } } });
    assert.equal(route, '/v2/studio/image/gen_image_v2');
    assert.equal(init.method, 'POST');
    assert.equal(object(JSON.parse(String(init.body))).model_version, 'midjourney');
    return Response.json({ code: 0, data: { asset_id: 'controlled-created-image' } });
  });
  const studio = new StudioGateway(client, [], new MemoryLinks());
  f.service.credentials = store;
  f.service.gateway = studio;
  try {
    const result = await callTool(
      toolRegistry(f.service, studio, 'full'),
      'ai_modeling_generate_image',
      input,
    );
    assert.equal(result.isError, undefined);
    assert.deepEqual(routes, [
      '/v2/studio/studio/whoami',
      '/v2/studio/user/profile/payment',
      '/v2/studio/image/gen_image_v2',
    ]);
    assert.equal(f.jobs.find(account, input.request_id + '-0')?.state, 'submitted');
  } finally {
    f.jobs.close();
    await rm(f.dir, { recursive: true, force: true });
  }
});

test('a parallel refresh during whoami transport failure reproduces SESSION_CHANGED before any paid image write', async () => {
  const f = await fixture();
  const store = new MemoryCredentials(session(-30));
  const newer = session(3600);
  let refreshes = 0;
  let payments = 0;
  let generations = 0;
  const client = new StudioClient(store, async (url) => {
    const route = new URL(url).pathname;
    if (route.includes('/whoami')) {
      refreshes++;
      // Another process refreshes this same account while the original read loses its connection.
      store.save(newer);
      throw Object.assign(new Error('Controlled connection failure'), { code: 'ECONNRESET' });
    }
    if (route.endsWith('/payment')) {
      payments++;
      return Response.json({ code: 0, data: { wallet: { total_credit: 100 } } });
    }
    assert.equal(route, '/v2/studio/image/gen_image_v2');
    generations++;
    return Response.json({ code: 0, data: { asset_id: 'controlled-created-image' } });
  });
  const studio = new StudioGateway(client, [], new MemoryLinks());
  f.service.credentials = store;
  f.service.gateway = studio;
  try {
    const definitions = toolRegistry(f.service, studio, 'full');
    const blocked = await callTool(definitions, 'ai_modeling_generate_image', input);
    assert.equal(blocked.isError, true);
    assert.deepEqual(blocked.structuredContent, {
      error: {
        code: 'SESSION_CHANGED',
        message: 'The Studio session changed before the request.',
        certainty: 'not_submitted',
      },
    });
    assert.equal(refreshes, 1, 'The original whoami must not be retried using replaced credentials.');
    assert.equal(payments, 0);
    assert.equal(generations, 0);
    assert.equal(f.jobs.find(account, input.request_id + '-0'), undefined);
    assert.equal(store.load(), newer, 'The newer same-account session remains intact.');

    // This is an explicit second invocation with the identical intent, only in this synthetic test.
    const resumed = await callTool(definitions, 'ai_modeling_generate_image', input);
    assert.equal(resumed.isError, undefined);
    assert.equal(refreshes, 1);
    assert.equal(payments, 1);
    assert.equal(generations, 1);
    assert.equal(f.jobs.find(account, input.request_id + '-0')?.state, 'submitted');
  } finally {
    f.jobs.close();
    await rm(f.dir, { recursive: true, force: true });
  }
});

test('a full image tool payment-read network failure does not prepare or submit a generation', async () => {
  const f = await fixture();
  const store = new MemoryCredentials(session(3600));
  let reads = 0;
  let generations = 0;
  const client = new StudioClient(store, async (url) => {
    const route = new URL(url).pathname;
    if (route.endsWith('/payment')) {
      reads++;
      throw Object.assign(new Error('Controlled payment connection failure'), { code: 'ECONNRESET' });
    }
    generations++;
    assert.fail('A failed balance preflight must not reach image generation.');
  });
  const studio = new StudioGateway(client, [], new MemoryLinks());
  f.service.credentials = store;
  f.service.gateway = studio;
  try {
    const result = await callTool(
      toolRegistry(f.service, studio, 'full'),
      'ai_modeling_generate_image',
      input,
    );
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, {
      error: {
        code: 'NETWORK_ERROR',
        message: 'Studio request failed without a confirmed response.',
        certainty: 'read',
      },
    });
    assert.equal(reads, 3, 'Only the documented read transport retry is allowed.');
    assert.equal(generations, 0);
    assert.equal(f.jobs.find(account, input.request_id + '-0'), undefined);
  } finally {
    f.jobs.close();
    await rm(f.dir, { recursive: true, force: true });
  }
});
