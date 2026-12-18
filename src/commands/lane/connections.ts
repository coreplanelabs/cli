import type { PolylaneAPI } from '../../generated/client';
import type { BotTemplate, IntegrationType } from '../../generated/types';

export type TemplateConnection = BotTemplate['connections'][number];

export interface ConnectionNeed {
  connection: string;
  need: string;
  connected: boolean;
  use: string;
  connectCommand: string;
}

const INTEGRATION_TYPE_KEYS: Record<IntegrationType, true> = {
  github: true,
  gitlab: true,
  slack: true,
  datadog: true,
  honeycomb: true,
  axiom: true,
  betterstack: true,
  openstatus: true,
  depot: true,
  incident_io: true,
  grafana: true,
  logfire: true,
  langsmith: true,
  braintrust: true,
  newrelic: true,
  sentry: true,
  mcp: true,
  devin: true,
  cursor: true,
  factory: true,
  capy: true,
  amp: true,
  mixpanel: true,
  posthog: true,
  amplitude: true,
  linear: true,
  coding_agent: true,
  circleci: true,
  blacksmith: true,
  vanta: true,
};

const INTEGRATION_TYPES: ReadonlySet<string> = new Set(Object.keys(INTEGRATION_TYPE_KEYS));

export function connectCommand(connection: string): string {
  return INTEGRATION_TYPES.has(connection)
    ? `polylane integration connect --type ${connection}`
    : `polylane cloud connect --provider ${connection}`;
}

export async function connectedTypes(api: PolylaneAPI, workspaceId: string): Promise<Set<string>> {
  const [integrations, clouds] = await Promise.all([
    api.integrationsList(workspaceId, { perPage: 100 }),
    api.cloudAccountsList(workspaceId, { perPage: 100 }),
  ]);
  const types = new Set<string>();
  for (const integration of integrations.items) types.add(integration.type);
  for (const account of clouds.items) types.add(account.provider);
  return types;
}

function needOf(use: TemplateConnection, connections: readonly TemplateConnection[]): string {
  if (use.group) {
    const others = connections.filter((c) => c.group === use.group && c.connection !== use.connection).map((c) => c.connection);
    return others.length > 0 ? `one of ${[use.connection, ...others].join(', ')}` : 'required';
  }
  return use.required ? 'required' : 'optional';
}

export function connectionNeeds(template: Pick<BotTemplate, 'connections'>, connected: ReadonlySet<string>): ConnectionNeed[] {
  return template.connections.map((use) => ({
    connection: use.connection,
    need: needOf(use, template.connections),
    connected: connected.has(use.connection),
    use: use.use,
    connectCommand: connectCommand(use.connection),
  }));
}

export function missingConnections(template: Pick<BotTemplate, 'connections'>, connected: ReadonlySet<string>): string[] {
  const missing: string[] = [];
  for (const use of template.connections) {
    if (use.required && !use.group && !connected.has(use.connection)) missing.push(use.connection);
  }
  const groups = new Set(template.connections.flatMap((use) => (use.group ? [use.group] : [])));
  for (const group of groups) {
    const members = template.connections.filter((use) => use.group === group);
    if (!members.some((use) => connected.has(use.connection))) missing.push(members.map((use) => use.connection).join(' or '));
  }
  return missing;
}

export function needsSummary(template: Pick<BotTemplate, 'connections'>): string {
  const required: string[] = template.connections.filter((use) => use.required && !use.group).map((use) => use.connection);
  const groups = new Set(template.connections.flatMap((use) => (use.group ? [use.group] : [])));
  for (const group of groups) {
    required.push(template.connections.filter((use) => use.group === group).map((use) => use.connection).join('|'));
  }
  return required.join(', ');
}
