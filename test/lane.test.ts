import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  connectStep,
  connectionNeeds,
  needLabel,
  needsSummary,
  nextSteps,
  unmetNeeds,
  type TemplateConnection,
} from '../src/commands/lane/connections';
import { builderBody, missingConnectionsHint } from '../src/commands/lane/create';
import { registry } from '../src/registry';
import { registerAllCommands } from '../src/commands';

const CONSOLE = 'https://console.example.test/acme';

function template(connections: Array<Partial<TemplateConnection> & { connection: string }>): { connections: TemplateConnection[] } {
  return { connections: connections.map((c) => ({ required: false, use: `uses ${c.connection}`, ...c }) as TemplateConnection) };
}

const deployLane = template([
  { connection: 'slack', required: true },
  { connection: 'github', group: 'code' },
  { connection: 'gitlab', group: 'code' },
  { connection: 'sentry' },
]);

describe('connectStep', () => {
  it('connects CLI-supported integrations with integration connect', () => {
    assert.equal(connectStep('github', CONSOLE), 'polylane integration connect --type github');
  });

  it('connects CLI-supported clouds with cloud connect', () => {
    assert.equal(connectStep('vercel', CONSOLE), 'polylane cloud connect --provider vercel');
  });

  it('sends a connection the CLI cannot connect to the console', () => {
    assert.equal(connectStep('gitlab', CONSOLE), `connect gitlab in the console: ${CONSOLE}/settings/integrations/gitlab`);
  });
});

describe('unmetNeeds', () => {
  it('names each required connection and each unmet group', () => {
    assert.deepEqual(unmetNeeds(deployLane, new Set()).map(needLabel), ['slack', 'github or gitlab']);
  });

  it('is met by one connection of a group and ignores optional ones', () => {
    assert.deepEqual(unmetNeeds(deployLane, new Set(['slack', 'gitlab'])), []);
  });

  it('checks a required row even inside a group, as the console does', () => {
    const mixed = template([
      { connection: 'github', required: true, group: 'code' },
      { connection: 'gitlab', group: 'code' },
    ]);
    assert.deepEqual(unmetNeeds(mixed, new Set(['gitlab'])), [['github']]);
    assert.deepEqual(unmetNeeds(mixed, new Set(['github'])), []);
  });
});

describe('nextSteps', () => {
  it('lists only what is still missing', () => {
    assert.deepEqual(nextSteps(unmetNeeds(deployLane, new Set(['github'])), CONSOLE), ['polylane integration connect --type slack']);
  });

  it('labels alternatives as a choice', () => {
    assert.deepEqual(nextSteps(unmetNeeds(deployLane, new Set(['slack'])), CONSOLE), [
      'one of github, gitlab:',
      '  polylane integration connect --type github',
      `  connect gitlab in the console: ${CONSOLE}/settings/integrations/gitlab`,
    ]);
  });
});

describe('connectionNeeds', () => {
  it('labels required, grouped and optional connections', () => {
    const needs = connectionNeeds(deployLane, new Set(['slack']), CONSOLE);
    assert.deepEqual(
      needs.map((n) => [n.connection, n.need, n.connected]),
      [
        ['slack', 'required', true],
        ['github', 'one of github, gitlab', false],
        ['gitlab', 'one of github, gitlab', false],
        ['sentry', 'optional', false],
      ]
    );
  });
});

describe('needsSummary', () => {
  it('lists required connections and groups as alternatives', () => {
    assert.equal(needsSummary(deployLane), 'slack, github|gitlab');
  });
});

describe('lane create helpers', () => {
  it('sends the description as the builder first message', () => {
    assert.deepEqual(builderBody('ws_1', { template: 'babysit-github-deployment', describe: 'acme/web', timezone: 'Europe/London' }), {
      workspaceId: 'ws_1',
      templateSlug: 'babysit-github-deployment',
      initialPrompt: 'acme/web',
      timezone: 'Europe/London',
    });
  });

  it('leaves the template out of a described lane', () => {
    assert.deepEqual(builderBody('ws_1', { describe: 'watch checkout errors' }), { workspaceId: 'ws_1', initialPrompt: 'watch checkout errors' });
  });

  it('hints the connect steps, then the create command', () => {
    assert.equal(
      missingConnectionsHint([['slack']], 'babysit-github-deployment', CONSOLE),
      'polylane integration connect --type slack\nthen: polylane lane create --template babysit-github-deployment'
    );
  });

  it('registers every lane command', () => {
    registerAllCommands();
    for (const name of ['lane templates', 'lane template', 'lane create', 'lane list', 'lane show']) {
      assert.equal(registry.resolve(name.split(' '))?.command.name, name);
    }
  });
});
