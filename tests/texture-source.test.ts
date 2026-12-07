/** Current-source texture checks run only before a new write and preserve old request identities. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { rm } from 'node:fs/promises';
import { StudioClient } from '../studio/api/client.ts';
import { StudioGateway } from '../studio/api/gateway.ts';
import { MemoryLinks } from '../studio/auth/artifact-links.ts';
import { normalize } from '../studio/contracts/schemas.ts';
import { object } from '../studio/contracts/errors.ts';
import { fixture, quote } from './helpers.ts';

type Row = Record<string, unknown>;
async function setup(source: Row = {}) {
  const f = await fixture();
  const calls: { method: string; pathname: string; body: Row }[] = [];
  const detail: Row = {
    id: 'project',
    is_owner: true,
    operator: { operator_id: 'source', status: 'success', ...source },
  };
  const client = new StudioClient(f.service.credentials, async (url, init) => {
    const pathname = new URL(url).pathname;
    const method = String(init.method ?? 'GET');
    const body = init.body ? object(JSON.parse(String(init.body))) : {};
    calls.push({ method, pathname, body });
    let data: Row;
    if (pathname.endsWith('/user/profile/payment')) data = { wallet: { total_credit: 100 } };
    else if (pathname.endsWith('/project/detail/v3/project')) data = detail;
    else if (/\/operation\/(pbr_generate|texture_upscaler|texture_model)$/.test(pathname))
      data = { project_id: 'project', operator_id: 'result' };
    else return assert.fail(`Unexpected request: ${method} ${pathname}`);
    return Response.json({ code: 0, data });
  });
  f.service.gateway = new StudioGateway(client, [f.dir], new MemoryLinks());
  return {
    ...f,
    detail,
    calls,
    posts: () => calls.filter((call) => call.method === 'POST'),
    close: async () => {
      f.jobs.close();
      await rm(f.dir, { recursive: true, force: true });
    },
  };
}

test('new upscale writes require an explicit 4K or 8K target without changing the legacy default', async () => {
  const omitted = { project_id: 'project', action: 'upscale' };
  const explicit = { ...omitted, texture_quality: 'standard' };
  assert.deepEqual(normalize('texture', omitted), normalize('texture', explicit));
  const f = await setup({ is_textured: true });
  try {
    for (const [index, input] of [omitted, explicit].entries()) {
      const result = await f.service.submit('texture', `quality-${index}`, input, 10);
      assert.equal(result.state, 'failed');
      assert.equal(object(result.error).code, 'INVALID_INPUT');
      assert.equal(object(result.error).certainty, 'not_submitted');
      assert.match(String(object(result.error).message), /detailed \(4K\) or ultra \(8K\)/);
      assert.equal(f.jobs.get(String(result.job_id)).input.texture_quality, 'standard');
    }
    assert.equal(f.posts().length, 0);
  } finally {
    await f.close();
  }
});

test('PBR and upscale stop on a known untextured source while generation remains available', async () => {
  for (const source of [{ is_textured: false }, { metadata: { is_textured: false } }]) {
    const f = await setup(source);
    try {
      for (const action of ['pbr', 'upscale']) {
        const result = await f.service.submit(
          'texture',
          action,
          { project_id: 'project', action, ...(action === 'upscale' ? { texture_quality: 'detailed' } : {}) },
          10,
        );
        assert.equal(result.state, 'failed');
        assert.equal(object(result.error).code, 'TEXTURE_REQUIRED');
        assert.equal(object(result.error).certainty, 'not_submitted');
      }
      assert.equal(f.posts().length, 0);
      const generated = await f.service.submit(
        'texture',
        'generate',
        { project_id: 'project', prompt: 'blue paint' },
        10,
      );
      assert.equal(generated.state, 'submitted');
      assert.equal(f.posts().length, 1);
      assert.match(f.posts()[0]!.pathname, /texture_model$/);
    } finally {
      await f.close();
    }
  }
});

test('valid texture enhancement keeps its native endpoint, engine and wire quality', async () => {
  const f = await setup({ is_textured: true, is_ultra_textured: false });
  try {
    for (const [action, quality, endpoint, wire] of [
      ['pbr', undefined, 'pbr_generate', undefined],
      ['upscale', 'detailed', 'texture_upscaler', 'detailed'],
      ['upscale', 'ultra', 'texture_upscaler', 'extreme'],
    ]) {
      const result = await f.service.submit(
        'texture',
        `${action}-${quality}`,
        { project_id: 'project', action, ...(quality ? { texture_quality: quality } : {}) },
        10,
      );
      assert.equal(result.state, 'submitted');
      const request = f.posts().at(-1)!;
      assert.match(request.pathname, new RegExp(`/${endpoint}$`));
      assert.deepEqual(request.body, {
        project_id: 'project',
        model_version: 'v3.0-20250812',
        ...(wire ? { texture_quality: wire } : {}),
      });
    }
    assert.equal(f.posts().length, 3);
  } finally {
    await f.close();
  }
});

test('known 8K sources cannot downgrade but can regenerate at 8K', async () => {
  const f = await setup({ is_textured: true, is_ultra_textured: true });
  try {
    const rejected = await f.service.submit(
      'texture',
      'downgrade',
      { project_id: 'project', action: 'upscale', texture_quality: 'detailed' },
      10,
    );
    assert.equal(rejected.state, 'failed');
    assert.equal(object(rejected.error).code, 'STUDIO_CAPABILITY_UNAVAILABLE');
    assert.equal(object(rejected.error).certainty, 'not_submitted');
    assert.equal(f.posts().length, 0);
    const sameResolution = await f.service.submit(
      'texture',
      'regenerate-8k',
      { project_id: 'project', action: 'upscale', texture_quality: 'ultra' },
      10,
    );
    assert.equal(sameResolution.state, 'submitted');
    assert.equal(f.posts().length, 1);
  } finally {
    await f.close();
  }
});

test('unknown texture facts and old processing records do not invent a current-source rejection', async () => {
  for (const source of [
    {},
    { texture_model: { texture_quality: 'extreme' } },
    {
      is_textured: true,
      is_ultra_textured: false,
      metadata: { is_textured: false, is_ultra_textured: true },
    },
  ]) {
    const f = await setup(source);
    try {
      for (const action of ['pbr', 'upscale']) {
        const result = await f.service.submit(
          'texture',
          action,
          { project_id: 'project', action, ...(action === 'upscale' ? { texture_quality: 'detailed' } : {}) },
          10,
        );
        assert.equal(result.state, 'submitted');
      }
      assert.equal(f.posts().length, 2);
    } finally {
      await f.close();
    }
  }
});

test('source version checks still take precedence over enhancement preflight', async () => {
  const f = await setup({ is_textured: false });
  try {
    const result = await f.service.submit(
      'texture',
      'changed',
      { project_id: 'project', expected_operator_id: 'old-source', action: 'pbr' },
      10,
    );
    assert.equal(object(result.error).code, 'PROJECT_CHANGED');
    assert.equal(f.posts().length, 0);
  } finally {
    await f.close();
  }
});

for (const state of ['succeeded', 'outcome_unknown'] as const)
  test(`legacy standard upscale ${state} survives same-request recovery without new reads or writes`, async () => {
    const f = await setup({ is_textured: false, is_ultra_textured: true });
    try {
      const input = { project_id: 'project', action: 'upscale' };
      const saved = f.jobs.prepare('test-account', 'legacy', 'texture', normalize('texture', input), quote);
      f.jobs.update(saved.job_id, state, {
        ...(state === 'succeeded'
          ? { remote_ids: { project_id: 'project', operator_id: 'old-result' }, progress: 100 }
          : { error: { code: 'NETWORK_ERROR', certainty: 'unknown' } }),
      });
      const before = f.jobs.get(saved.job_id);
      for (const parameters of [input, { ...input, texture_quality: 'standard' }]) {
        const result = await f.service.submit('texture', 'legacy', parameters, 10);
        assert.equal(result.job_id, saved.job_id);
        assert.equal(result.state, state);
        assert.deepEqual(f.jobs.get(saved.job_id), before);
      }
      assert.deepEqual(f.calls, []);
    } finally {
      await f.close();
    }
  });

test('a legacy prepared upscale keeps its identity but must pass the new-write target check', async () => {
  const f = await setup({ is_textured: true });
  try {
    const input = { project_id: 'project', action: 'upscale' };
    const saved = f.jobs.prepare('test-account', 'prepared', 'texture', normalize('texture', input), quote);
    const result = await f.service.submit('texture', 'prepared', input, 10);
    assert.equal(result.job_id, saved.job_id);
    assert.equal(result.state, 'failed');
    assert.equal(object(result.error).code, 'INVALID_INPUT');
    assert.equal(f.jobs.get(saved.job_id).input_hash, saved.input_hash);
    assert.equal(f.posts().length, 0);
  } finally {
    await f.close();
  }
});
