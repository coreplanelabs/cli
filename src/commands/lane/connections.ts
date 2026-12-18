import type { PolylaneAPI } from '../../generated/client';
import type { BotTemplate } from '../../generated/types';
import { TYPE_OPTIONS } from '../integration/connect';
import { PROVIDER_OPTIONS } from '../cloud/connect';

export type TemplateConnection = BotTemplate['connections'][number];

export interface ConnectionNeed {
  connection: string;
  need: string;
  connected: boolean;
  use: string;
  connectStep: string;
}

export type UnmetNeed = string[];

const CONNECTABLE_INTEGRATIONS: ReadonlySet<string> = new Set(TYPE_OPTIONS.map((option) => option.value));
const CONNECTABLE_CLOUDS: ReadonlySet<string> = new Set(PROVIDER_OPTIONS.map((option) => option.value));
const PAGE_SIZE = 100;

export function connectStep(connection: string, workspaceConsoleUrl: string): string {
  if (CONNECTABLE_INTEGRATIONS.has(connection)) return `polylane integration connect --type ${connection}`;
  if (CONNECTABLE_CLOUDS.has(connection)) return `polylane cloud connect --provider ${connection}`;
  return `connect ${connection} in the console: ${workspaceConsoleUrl}/settings/integrations/${connection}`;
}

async function allPages<T>(read: (page: number) => Promise<{ items: T[]; count: number }>): Promise<T[]> {
  const items: T[] = [];
  for (let page = 1; ; page++) {
    const result = await read(page);
    items.push(...result.items);
    if (result.items.length < PAGE_SIZE || items.length >= result.count) return items;
  }
}

export async function connectedTypes(api: PolylaneAPI, workspaceId: string): Promise<Set<string>> {
  const [integrations, clouds] = await Promise.all([
    allPages((page) => api.integrationsList(workspaceId, { perPage: PAGE_SIZE, page })),
    allPages((page) => api.cloudAccountsList(workspaceId, { perPage: PAGE_SIZE, page })),
  ]);
  const types = new Set<string>();
  for (const integration of integrations) types.add(integration.type);
  for (const account of clouds) types.add(account.provider);
  return types;
}

function groupsOf(template: Pick<BotTemplate, 'connections'>): Map<string, TemplateConnection[]> {
  const groups = new Map<string, TemplateConnection[]>();
  for (const use of template.connections) {
    if (use.group) groups.set(use.group, [...(groups.get(use.group) ?? []), use]);
  }
  return groups;
}

export function unmetNeeds(template: Pick<BotTemplate, 'connections'>, connected: ReadonlySet<string>): UnmetNeed[] {
  const unmet: UnmetNeed[] = [];
  for (const use of template.connections) {
    if (use.required && !connected.has(use.connection)) unmet.push([use.connection]);
  }
  for (const members of groupsOf(template).values()) {
    if (members.some((use) => connected.has(use.connection) || use.required)) continue;
    unmet.push(members.map((use) => use.connection));
  }
  return unmet;
}

export function needLabel(need: UnmetNeed): string {
  return need.join(' or ');
}

export function nextSteps(unmet: UnmetNeed[], workspaceConsoleUrl: string): string[] {
  const steps: string[] = [];
  for (const need of unmet) {
    if (need.length === 1) {
      steps.push(connectStep(need[0]!, workspaceConsoleUrl));
      continue;
    }
    steps.push(`one of ${need.join(', ')}:`);
    for (const connection of need) steps.push(`  ${connectStep(connection, workspaceConsoleUrl)}`);
  }
  return steps;
}

function needOf(use: TemplateConnection, groups: Map<string, TemplateConnection[]>): string {
  if (use.required) return 'required';
  const members = use.group ? (groups.get(use.group) ?? []) : [];
  if (members.length > 1) return `one of ${members.map((member) => member.connection).join(', ')}`;
  return 'optional';
}

export function connectionNeeds(template: Pick<BotTemplate, 'connections'>, connected: ReadonlySet<string>, workspaceConsoleUrl: string): ConnectionNeed[] {
  const groups = groupsOf(template);
  return template.connections.map((use) => ({
    connection: use.connection,
    need: needOf(use, groups),
    connected: connected.has(use.connection),
    use: use.use,
    connectStep: connectStep(use.connection, workspaceConsoleUrl),
  }));
}

export function needsSummary(template: Pick<BotTemplate, 'connections'>): string {
  const needs: string[] = template.connections.filter((use) => use.required).map((use) => use.connection);
  for (const members of groupsOf(template).values()) {
    if (members.some((use) => use.required)) continue;
    needs.push(members.map((use) => use.connection).join('|'));
  }
  return needs.join(', ');
}
