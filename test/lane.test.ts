import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { connectCommand, connectionNeeds, missingConnections, needsSummary, type TemplateConnection } from '../src/commands/lane/connections';
import { builderBody, missingConnectionsHint } from '../src/commands/lane/create';
import { registry } from '../src/registry';
import { registerAllCommands } from '../src/commands';

function template(connections: Array<Partial<TemplateConnection> & { connection: string }>): { connections: TemplateConnection[] } {
  return { connections: connections.map((c) => ({ required: false, use: `uses ${c.connection}`, ...c }) as TemplateConnection) };
}

const deployWatcher = template([
  { connection: 'github', required: true },
  { connection: 'cloudflare', required: true, group: 'host' },
  { connection: 'vercel', required: true, group: 'host' },
  { connection: 'slack' },
]);

describe('connectCommand', () => {
  it('connects integrations with integration connect', () => {
    assert.equal(connectCommand('github'), 'polylane integration connect --type github');
  });

  it('connects clouds with cloud connect', () => {
    assert.equal(connectCommand('vercel'), 'polylane cloud connect --provider vercel');
  });
});

describe('missingConnections', () => {
  it('names each required connection and each unmet group', () => {
    assert.deepEqual(missingConnections(deployWatcher, new Set()), ['github', 'cloudflare or vercel']);
  });

  it('is satisfied by one connection of a group and ignores optional ones', () => {
    assert.deepEqual(missingConnections(deployWatcher, new Set(['github', 'vercel'])), []);
  });
});

describe('connectionNeeds', () => {
  it('labels required, grouped and optional connections with their connect command', () => {
    const needs = connectionNeeds(deployWatcher, new Set(['github']));
    assert.deepEqual(
      needs.map((n) => [n.connection, n.need, n.connected]),
      [
        ['github', 'required', true],
        ['cloudflare', 'one of cloudflare, vercel', false],
        ['vercel', 'one of vercel, cloudflare', false],
        ['slack', 'optional', false],
      ]
    );
    assert.equal(needs[2]!.connectCommand, 'polylane cloud connect --provider vercel');
  });
});

describe('needsSummary', () => {
  it('lists required connections and groups as alternatives', () => {
    assert.equal(needsSummary(deployWatcher), 'github, cloudflare|vercel');
  });
});

describe('lane create', () => {
  it('sends the description as the builder first message', () => {
    assert.deepEqual(builderBody('ws_1', { template: 'deploy-watcher', describe: 'the api Worker', timezone: 'Europe/London' }), {
      workspaceId: 'ws_1',
      templateSlug: 'deploy-watcher',
      initialPrompt: 'the api Worker',
      timezone: 'Europe/London',
    });
  });

  it('leaves the template out of a described lane', () => {
    assert.deepEqual(builderBody('ws_1', { describe: 'watch checkout errors' }), { workspaceId: 'ws_1', initialPrompt: 'watch checkout errors' });
  });

  it('hints the connect commands, then the create command', () => {
    assert.equal(
      missingConnectionsHint(['github', 'cloudflare or vercel'], 'deploy-watcher'),
      'polylane integration connect --type github\npolylane cloud connect --provider cloudflare\nthen: polylane lane create --template deploy-watcher'
    );
  });

  it('is registered under the lane resource', () => {
    registerAllCommands();
    for (const name of ['lane templates', 'lane template', 'lane create', 'lane list', 'lane show']) {
      assert.equal(registry.resolve(name.split(' '))?.command.name, name);
    }
  });
});
