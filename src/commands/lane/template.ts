import type { Command } from '../../command';
import type { Config } from '../../config/schema';
import { PolylaneAPI } from '../../generated/client';
import { outputJson } from '../../output/json';
import { outputKeyValue, outputTable } from '../../output/text';
import { requireWorkspace, requirePositional } from '../helpers';
import { connectedTypes, connectionNeeds, needLabel, nextSteps, unmetNeeds } from './connections';
import { workspaceConsoleUrl } from './workspace-url';

export const laneTemplateCommand: Command = {
  name: 'lane template',
  description: 'Show a lane template: what it does and which connections it needs',
  operationId: 'bots.templates.get',
  positional: [{ name: 'slug', description: 'Template slug, from `polylane lane templates`' }],
  examples: ['polylane lane template babysit-github-deployment'],
  async execute(config: Config, _flags, args: Record<string, unknown>): Promise<void> {
    const workspaceId = await requireWorkspace(config);
    const slug = requirePositional(args, 0, 'slug');
    const api = new PolylaneAPI(config);
    const [template, connected, consoleUrl] = await Promise.all([
      api.botsTemplatesGet(slug),
      connectedTypes(api, workspaceId),
      workspaceConsoleUrl(config, api, workspaceId),
    ]);
    const connections = connectionNeeds(template, connected, consoleUrl);
    const unmet = unmetNeeds(template, connected);
    const create = `polylane lane create --template ${template.slug}`;
    const next = unmet.length === 0 ? [create] : [...nextSteps(unmet, consoleUrl), `then: ${create}`];

    if (config.output === 'json') {
      outputJson({
        slug: template.slug,
        name: template.name,
        category: template.category,
        description: template.description,
        connections,
        missing: unmet.map(needLabel),
        ready: unmet.length === 0,
        next,
      });
      return;
    }

    outputKeyValue([
      ['slug', template.slug],
      ['name', template.name],
      ['category', template.category],
      ['description', template.description],
    ]);
    process.stdout.write('\nConnections:\n');
    outputTable(
      ['Connection', 'Need', 'Connected', 'Use'],
      connections.map((c) => [c.connection, c.need, c.connected ? 'yes' : 'no', c.use])
    );
    process.stdout.write('\nNext:\n');
    for (const step of next) process.stdout.write(`  ${step}\n`);
  },
};
