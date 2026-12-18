import type { Command } from '../../command';
import type { Config } from '../../config/schema';
import { PolylaneAPI } from '../../generated/client';
import { outputJson } from '../../output/json';
import { outputKeyValue, outputTable } from '../../output/text';
import { requireWorkspace, requirePositional } from '../helpers';
import { connectedTypes, connectionNeeds, missingConnections } from './connections';

export const laneTemplateCommand: Command = {
  name: 'lane template',
  description: 'Show a lane template: what it does and which connections it needs',
  operationId: 'bots.templates.get',
  positional: [{ name: 'slug', description: 'Template slug, from `polylane lane templates`' }],
  examples: ['polylane lane template deploy-watcher'],
  async execute(config: Config, _flags, args: Record<string, unknown>): Promise<void> {
    const workspaceId = await requireWorkspace(config);
    const slug = requirePositional(args, 0, 'slug');
    const api = new PolylaneAPI(config);
    const [template, connected] = await Promise.all([api.botsTemplatesGet(slug), connectedTypes(api, workspaceId)]);
    const connections = connectionNeeds(template, connected);
    const missing = missingConnections(template, connected);
    const next = missing.length === 0 ? `polylane lane create --template ${template.slug}` : null;

    if (config.output === 'json') {
      outputJson({
        slug: template.slug,
        name: template.name,
        category: template.category,
        description: template.description,
        connections,
        missing,
        ready: missing.length === 0,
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
    if (next) {
      process.stdout.write(`  ${next}\n`);
      return;
    }
    for (const c of connections) {
      if (!c.connected && c.need !== 'optional') process.stdout.write(`  ${c.connectCommand}\n`);
    }
    process.stdout.write(`  then: polylane lane create --template ${template.slug}\n`);
  },
};
