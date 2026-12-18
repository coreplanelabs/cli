import type { Command } from '../../command';
import type { Config } from '../../config/schema';
import { PolylaneAPI } from '../../generated/client';
import { formatOutput } from '../../output/formatter';
import { requireWorkspace, requirePositional } from '../helpers';

export const laneShowCommand: Command = {
  name: 'lane show',
  description: 'Show a lane',
  operationId: 'bots.get',
  positional: [{ name: 'lane-id', description: 'Lane ID, from `polylane lane list`' }],
  async execute(config: Config, _flags, args: Record<string, unknown>): Promise<void> {
    const workspaceId = await requireWorkspace(config);
    const id = requirePositional(args, 0, 'lane-id');
    const api = new PolylaneAPI(config);
    formatOutput(config, await api.botsGet(workspaceId, id));
  },
};
