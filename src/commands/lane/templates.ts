import type { Command } from '../../command';
import type { Config } from '../../config/schema';
import { PolylaneAPI } from '../../generated/client';
import { formatList } from '../../output/formatter';
import { requireWorkspace, getArgString, getArgBoolean } from '../helpers';
import { connectedTypes, needLabel, needsSummary, unmetNeeds } from './connections';

export const laneTemplatesCommand: Command = {
  name: 'lane templates',
  description: 'List lane templates, with what each needs connected',
  operationId: 'bots.templates.list',
  options: [
    { flag: '--category <c>', description: 'Only one category (deployments, alerts, errors, costs, ...)', type: 'string' },
    { flag: '--ready', description: 'Only templates whose required connections are all connected', type: 'boolean' },
    { flag: '--full', description: 'Return full template objects', type: 'boolean' },
  ],
  examples: ['polylane lane templates', 'polylane lane templates --category errors', 'polylane lane templates --ready'],
  async execute(config: Config, _flags, args: Record<string, unknown>): Promise<void> {
    const workspaceId = await requireWorkspace(config);
    const category = getArgString(args, 'category');
    const api = new PolylaneAPI(config);
    const [result, connected] = await Promise.all([api.botsTemplatesList(), connectedTypes(api, workspaceId)]);

    const templates = result.items
      .filter((template) => !category || template.category === category)
      .map((template) => ({ template, missing: unmetNeeds(template, connected).map(needLabel) }))
      .filter(({ missing }) => getArgBoolean(args, 'ready') !== true || missing.length === 0);

    if (getArgBoolean(args, 'full') === true) {
      formatList(config, { items: templates.map(({ template }) => template as unknown as Record<string, unknown>), count: templates.length });
      return;
    }

    const items = templates.map(({ template, missing }) => ({
      slug: template.slug,
      name: template.name,
      category: template.category,
      description: template.description,
      needs: needsSummary(template),
      missing: missing.join(', '),
      ready: missing.length === 0,
    }));
    formatList(
      config,
      { items, count: items.length },
      {
        headers: ['Slug', 'Name', 'Category', 'Needs', 'Ready'],
        rows: (item) => [item.slug, item.name, item.category, item.needs, item.ready ? 'yes' : `no (connect ${item.missing})`],
      }
    );
  },
};
