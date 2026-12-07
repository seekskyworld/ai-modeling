/** Motion code-point limits remain consistent through schema discovery and the real CLI bridge. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { toolMetadata } from '../cli/commands.ts';
import { Operations } from '../studio/api/operations.ts';
import type { StudioClient } from '../studio/api/client.ts';
import { normalize } from '../studio/contracts/schemas.ts';
import { prompt as generalPrompt } from '../studio/contracts/primitives.ts';
import { array, object } from '../studio/contracts/errors.ts';
import { fixture, quote } from './helpers.ts';

const toolName = 'ai_modeling_motion';
const parameters = (prompt: string) => ({ segments: [{ prompt, duration_seconds: 3 }] });
const input = (request: string, prompt: string) => ({
  request_id: request,
  max_estimated_credits: 10,
  parameters: parameters(prompt),
});
function promptSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const parameters = object(object(schema.properties).parameters);
  const segments = object(object(parameters.properties).segments);
  return object(object(object(segments.items).properties).prompt);
}

test('motion accepts 1000 code points without truncating non-BMP or combining characters', () => {
  for (const prompt of [
    'a'.repeat(1000),
    '行'.repeat(1000),
    '🦊'.repeat(1000),
    '行🦊'.repeat(500),
    'e\u0301'.repeat(500),
  ]) {
    const source = parameters(` \t${prompt}\n `);
    const untouched = structuredClone(source);
    assert.deepEqual(normalize('motion', source), parameters(prompt));
    assert.deepEqual(source, untouched);
  }
});

test('motion rejects blank text and more than 1000 code points after trimming', () => {
  for (const prompt of [
    '',
    ' \t\n\uFEFF',
    'a'.repeat(1001),
    '🦊'.repeat(1001),
    '行🦊'.repeat(500) + 'a',
    'e\u0301'.repeat(500) + 'a',
  ])
    assert.throws(() => normalize('motion', parameters(` ${prompt} `)), { name: 'ZodError' });
});

test('previously accepted motion inputs retain their trimmed value and general prompt limits stay unchanged', () => {
  for (const prompt of ['walk then wave', ' 前进，再挥手。 ', '👋'.repeat(500), ' e\u0301\t'])
    assert.deepEqual(normalize('motion', parameters(prompt)), parameters(generalPrompt.parse(prompt)));
  assert.equal(generalPrompt.safeParse('🦊'.repeat(1000)).success, true);
  assert.equal(generalPrompt.safeParse('🦊'.repeat(1001)).success, false);
  assert.equal(normalize('motion', parameters('🦊'.repeat(501))).segments instanceof Array, true);
});

test('published motion schema and fromJSONSchema count non-BMP text in Unicode code points', () => {
  const metadata = toolMetadata('studio').find((tool) => tool.name === toolName)!;
  const schema = z.fromJSONSchema(metadata.inputSchema);
  const descriptor = promptSchema(metadata.inputSchema);
  assert.equal(descriptor.minLength, 1);
  assert.equal(descriptor.maxLength, 1000);
  const valid = input('json-schema', '🦊'.repeat(1000));
  assert.deepEqual(schema.parse(valid), valid);
  for (const text of ['a'.repeat(1001), '🦊'.repeat(1001)]) {
    const oversized = input('oversized', text);
    assert.equal(schema.safeParse(oversized).success, false);
    assert.throws(() => normalize('motion', oversized.parameters), { name: 'ZodError' });
  }
  // JSON Schema does not describe trim: an external prevalidator counts surrounding whitespace.
  // This existing transport distinction is separate from Unicode counting and does not relax the bound.
  const padded = input('trim-boundary', ` ${'🦊'.repeat(1000)} `);
  assert.equal(schema.safeParse(padded).success, false);
  assert.deepEqual(normalize('motion', padded.parameters), valid.parameters);
});

test(
  'real stdio MCP to production CLI accepts Unicode motion and rejects invalid text before any remote write',
  { timeout: 60000 },
  async () => {
    const f = await fixture();
    const trace = path.join(f.dir, 'trace.jsonl');
    await writeFile(trace, '');
    await writeFile(path.join(f.dir, 'login-complete'), 'synthetic login');
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === 'string' && !/^(?:AI_MODELING_|TRIPO_|LIVE27_)/.test(entry[0]),
      ),
    );
    Object.assign(env, {
      AI_MODELING_DATA_DIR: f.dir,
      AI_MODELING_OUTPUT_DIR: path.join(f.dir, 'output'),
      AI_MODELING_PROFILE: 'motion-unicode-test',
      LIVE27_TRACE: trace,
      LIVE27_CASE: 'resume',
    });
    // The existing loader blocks private JSON/network access and replaces only application dependencies.
    const client = new Client({ name: 'motion-unicode-protocol', version: '1' });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('./live27-auth-mcp-fixture.ts', import.meta.url)), 'studio'],
      env,
      stderr: 'pipe',
    });
    const records = async () =>
      (await readFile(trace, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((line) => object(JSON.parse(line)));
    try {
      await client.connect(transport);
      const spec = (await client.listTools()).tools.find((tool) => tool.name === toolName)!;
      const advertised = z.fromJSONSchema(spec.inputSchema as Parameters<typeof z.fromJSONSchema>[0]);
      assert.equal(promptSchema(spec.inputSchema).maxLength, 1000);
      for (const [index, prompt] of ['', ' \n\t', 'a'.repeat(1001), '🦊'.repeat(1001)].entries()) {
        const result = await client.callTool({
          name: toolName,
          arguments: input(`invalid-${index}`, prompt),
        });
        assert.equal(result.isError, true);
        assert.equal(object(object(result.structuredContent).error).code, 'INVALID_INPUT');
        assert.equal(f.jobs.find('test-account', `invalid-${index}`), undefined);
      }
      assert.equal(
        (await records()).some(
          (row) => String(row.kind).startsWith('business-') || row.kind === 'ensure-login',
        ),
        false,
      );
      const valid = input('unicode-motion', '🦊'.repeat(1000));
      assert.deepEqual(advertised.parse(valid), valid);
      const response = await client.callTool({ name: toolName, arguments: valid });
      assert.notEqual(response.isError, true, JSON.stringify(response));
      const result = object(object(response.structuredContent).result);
      assert.equal(result.state, 'submitted');
      const saved = f.jobs.find('test-account', valid.request_id)!;
      assert.ok(saved);
      assert.equal(saved.operation, 'motion');
      assert.deepEqual(saved.input, parameters('🦊'.repeat(1000)));
      const native = new Operations(
        {
          request: async () => assert.fail('Building native motion must not query another account resource.'),
        } as unknown as StudioClient,
        [],
      );
      assert.deepEqual(await native.build(saved), {
        route: '/v2/studio/motion/generate',
        body: parameters('🦊'.repeat(1000)),
      });
      const repeated = await client.callTool({ name: toolName, arguments: valid });
      assert.equal(object(object(repeated.structuredContent).result).job_id, saved.job_id);

      // A previously accepted prompt has the same normalized intent and remains recoverable.
      const legacyInput = input('legacy-motion', '  walk 👋  ');
      const legacy = f.jobs.prepare(
        'test-account',
        legacyInput.request_id,
        'motion',
        parameters(generalPrompt.parse('  walk 👋  ')),
        quote,
      );
      f.jobs.update(legacy.job_id, 'succeeded', { remote_ids: { task_id: 'legacy-motion-task' } });
      const recovered = await client.callTool({ name: toolName, arguments: legacyInput });
      assert.equal(object(object(recovered.structuredContent).result).job_id, legacy.job_id);
      assert.equal(object(object(recovered.structuredContent).result).state, 'succeeded');
      const rows = await records();
      assert.equal(rows.filter((row) => row.kind === 'business-submit').length, 1);
      assert.ok(rows.some((row) => row.kind === 'cli-process' && array(row.args).includes('--input-stdin')));
      assert.equal(
        rows.some((row) => row.kind === 'ensure-login'),
        false,
      );
    } finally {
      await client.close();
      await transport.close();
      f.jobs.close();
      await rm(f.dir, { recursive: true, force: true });
    }
  },
);
