import type { Command } from '../../command';
import type { Config } from '../../config/schema';
import { PolylaneAPI } from '../../generated/client';
import { formatList } from '../../output/formatter';
import { projectItems } from '../../output/project';
import { requireWorkspace, getArgNumber, getArgBoolean } from '../helpers';

const FIELDS = ['id', 'name', 'kind', 'templateSlug', 'disabled', 'lastRunAt', '_html_url'];

export const laneListCommand: Command = {
  name: 'lane list',
  description: 'List the lanes in the current workspace',
  operationId: 'bots.list',
  options: [
    { flag: '--limit <n>', description: 'Max items (default 50)', type: 'number' },
    { flag: '--full', description: 'Return full objects', type: 'boolean' },
  ],
  async execute(config: Config, _flags, args: Record<string, unknown>): Promise<void> {
    const workspaceId = await requireWorkspace(config);
    const api = new PolylaneAPI(config);
    const result = await api.botsList(workspaceId, { perPage: getArgNumber(args, 'limit') ?? 50 });
    const items = result.items as unknown as Array<Record<string, unknown>>;

    if (getArgBoolean(args, 'full') === true) {
      formatList(config, { items, count: result.count });
      return;
    }

    formatList(
      config,
      { items: projectItems(items, FIELDS), count: result.count },
      {
        headers: ['ID', 'Name', 'Kind', 'Template', 'On', 'Last run'],
        rows: (item) => [
          String(item.id ?? ''),
          String(item.name ?? ''),
          String(item.kind ?? ''),
          String(item.templateSlug ?? ''),
          item.disabled ? 'no' : 'yes',
          String(item.lastRunAt ?? ''),
        ],
      }
    );
  },
};
