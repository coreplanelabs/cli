import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { laneCreateCommand } from '../src/commands/lane/create';
import { CLIError } from '../src/errors/base';
import { ExitCode } from '../src/errors/codes';
import { mockConfig } from './helpers/config';
import type { GlobalFlags } from '../src/types/flags';

const WS = `ws_${'a'.repeat(32)}`;

interface Fake {
  template: { slug: string; name: string; connections: Array<{ connection: string; required: boolean; use: string; group?: string }> };
  integrationPages: Array<Array<{ type: string }>>;
  integrationCount: number;
}

function envelope(result: unknown, status = 200): Response {
  return new Response(JSON.stringify({ success: status < 400, error: null, result }), { status, headers: { 'content-type': 'application/json' } });
}

describe('lane create', () => {
  const originalFetch = globalThis.fetch;
  const originalStdout = process.stdout.write.bind(process.stdout);
  const originalStderr = process.stderr.write.bind(process.stderr);
  let calls: string[] = [];
  let stdout = '';
  let fake: Fake;

  beforeEach(() => {
    calls = [];
    stdout = '';
    fake = {
      template: { slug: 'babysit-github-deployment', name: 'Deploy babysitter', connections: [{ connection: 'sentry', required: true, use: 'reads errors' }] },
      integrationPages: [[{ type: 'sentry' }]],
      integrationCount: 1,
    };
    process.stdout.write = ((chunk: unknown): boolean => {
      stdout += String(chunk);
      return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((): boolean => true) as typeof process.stderr.write;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      const key = `${init?.method ?? 'GET'} ${url.pathname}`;
      calls.push(`${key}${url.search}`);
      if (key === `GET /v1/workspaces/${WS}`) return envelope({ id: WS, slug: 'acme' });
      if (key === `GET /v1/bots/${WS}/capacity`) return envelope({ count: 0, limit: -1 });
      if (key === `GET /v1/bots/templates/${fake.template.slug}`) return envelope(fake.template);
      if (key === `GET /v1/integrations/${WS}`) {
        const page = Number(url.searchParams.get('page') ?? '1');
        return envelope({ items: fake.integrationPages[page - 1] ?? [], count: fake.integrationCount });
      }
      if (key === `GET /v1/cloud_accounts/${WS}`) return envelope({ items: [], count: 0 });
      if (key === 'POST /v1/bots/builder') return envelope({ builderId: 'thread_1', draft: { name: 'Deploy babysitter' }, version: 1, committedBotId: null, editingBotId: null }, 201);
      return envelope(null, 404);
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    process.stdout.write = originalStdout;
    process.stderr.write = originalStderr;
  });

  const run = (args: Record<string, unknown>) =>
    laneCreateCommand.execute(mockConfig({ workspaceId: WS, apiKey: 'sk_test' }), {} as GlobalFlags, { noBrowser: true, ...args });

  it('starts the builder without a lane capacity preflight', async () => {
    await run({ template: 'babysit-github-deployment' });
    assert.ok(calls.some((c) => c.startsWith('POST /v1/bots/builder')));
    assert.ok(!calls.some((c) => c.includes('/capacity')));
    assert.equal(JSON.parse(stdout).url, 'https://console.example.test/acme/bots/builder/thread_1');
  });

  it('counts a connection on a later page', async () => {
    fake.integrationPages = [Array.from({ length: 100 }, () => ({ type: 'github' })), [{ type: 'sentry' }]];
    fake.integrationCount = 101;
    await run({ template: 'babysit-github-deployment' });
    assert.ok(calls.some((c) => c.startsWith(`GET /v1/integrations/${WS}`) && c.includes('page=2')));
    assert.ok(calls.some((c) => c.startsWith('POST /v1/bots/builder')));
  });

  it('refuses a missing connection with a console step when the CLI cannot connect it', async () => {
    fake.template.connections = [{ connection: 'gitlab', required: true, use: 'reads merge requests' }];
    await assert.rejects(run({ template: 'babysit-github-deployment' }), (err: unknown) => {
      assert.ok(err instanceof CLIError);
      assert.equal(err.exitCode, ExitCode.USAGE);
      assert.match(String(err.hint), /connect gitlab in the console: .*\/acme\/settings\/integrations\/gitlab/);
      return true;
    });
    assert.ok(!calls.some((c) => c.startsWith('POST /v1/bots/builder')));
  });
});
