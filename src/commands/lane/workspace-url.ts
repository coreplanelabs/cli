import type { Config } from '../../config/schema';
import type { PolylaneAPI } from '../../generated/client';
import { consoleBaseUrl } from '../../auth/oauth';

export async function workspaceConsoleUrl(config: Config, api: PolylaneAPI, workspaceId: string): Promise<string> {
  const workspace = await api.workspacesGet(workspaceId);
  return `${consoleBaseUrl(config)}/${workspace.slug}`;
}
