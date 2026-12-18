import type { Command } from '../../command';
import type { Config } from '../../config/schema';
import { PolylaneAPI } from '../../generated/client';
import { consoleBaseUrl } from '../../auth/oauth';
import { CLIError } from '../../errors/base';
import { ExitCode } from '../../errors/codes';
import { formatOutput } from '../../output/formatter';
import { outputJson } from '../../output/json';
import { openBrowser } from '../../utils/browser';
import { isInteractive } from '../../utils/env';
import { requireWorkspace, getArgString, getArgBoolean, waitForBrowserCompletion } from '../helpers';
import { connectCommand, connectedTypes, missingConnections } from './connections';

type BuilderBody = Parameters<PolylaneAPI['botsBuilderCreate']>[0];

const WAIT_MS = 15 * 60_000;

export function builderBody(
  workspaceId: string,
  opts: { template?: string; describe?: string; name?: string; timezone?: string }
): BuilderBody {
  const body: BuilderBody = { workspaceId };
  if (opts.template) body.templateSlug = opts.template;
  if (opts.describe) body.initialPrompt = opts.describe;
  if (opts.name) body.name = opts.name;
  if (opts.timezone) body.timezone = opts.timezone;
  return body;
}

export function missingConnectionsHint(missing: string[], template: string): string {
  const commands = missing.map((need) => connectCommand(need.split(' or ')[0]!));
  return [...commands, `then: polylane lane create --template ${template}`].join('\n');
}

function localTimezone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

export const laneCreateCommand: Command = {
  name: 'lane create',
  description: 'Start a lane from a template or a description, and open the lane builder',
  operationId: 'bots.builder.create',
  options: [
    { flag: '--template <slug>', description: 'Start from a template (see `polylane lane templates`)', type: 'string' },
    { flag: '--describe <text>', description: 'What the lane should watch and do. With --template: which resources to watch', type: 'string' },
    { flag: '--name <name>', description: "The lane's name", type: 'string' },
    { flag: '--no-browser', description: 'Print the builder link without opening it', type: 'boolean' },
    { flag: '--wait', description: 'Wait until the lane is created in the builder, then print it', type: 'boolean' },
  ],
  examples: [
    'polylane lane create --template deploy-watcher --describe "the api and web Workers"',
    'polylane lane create --describe "Watch checkout errors in Sentry and open a fix PR when they spike"',
    'polylane lane create --template deploy-watcher --no-browser --wait --output json',
  ],
  async execute(config: Config, _flags, args: Record<string, unknown>): Promise<void> {
    const workspaceId = await requireWorkspace(config);
    const template = getArgString(args, 'template');
    const describe = getArgString(args, 'describe');
    if (!template && !describe) {
      throw new CLIError(
        'Say what the lane should do: pick a template or describe it',
        ExitCode.USAGE,
        'polylane lane templates\n' +
          'then: polylane lane create --template <slug>\n' +
          'or:   polylane lane create --describe "<what the lane should watch and do>"'
      );
    }

    const body = builderBody(workspaceId, { template, describe, name: getArgString(args, 'name'), timezone: localTimezone() });
    const api = new PolylaneAPI(config);

    if (config.dryRun) {
      await api.botsBuilderCreate(body);
      outputJson(body);
      return;
    }

    const capacity = await api.botsCapacityGet(workspaceId);
    if (capacity.count >= capacity.limit) {
      throw new CLIError(
        `This workspace has ${capacity.count} of ${capacity.limit} lanes its plan allows`,
        ExitCode.QUOTA,
        'polylane lane list\nor: polylane subscription upgrade'
      );
    }

    if (template) {
      const [found, connected] = await Promise.all([api.botsTemplatesGet(template), connectedTypes(api, workspaceId)]);
      const missing = missingConnections(found, connected);
      if (missing.length > 0) {
        throw new CLIError(
          `The ${found.name} lane needs ${missing.join(', ')} connected first`,
          ExitCode.USAGE,
          missingConnectionsHint(missing, found.slug)
        );
      }
    }

    const [session, workspace] = await Promise.all([api.botsBuilderCreate(body), api.workspacesGet(workspaceId)]);
    const url = `${consoleBaseUrl(config)}/${workspace.slug}/bots/builder/${session.builderId}`;
    const wait = getArgBoolean(args, 'wait') === true;

    if (!wait) {
      if (config.output === 'json') {
        outputJson({ builderId: session.builderId, url, name: session.draft.name, templateSlug: template ?? null, laneId: session.committedBotId });
      } else {
        process.stdout.write(`${url}\n`);
        if (!config.quiet) process.stderr.write('Review the draft in the lane builder, then create the lane there.\n');
      }
      if (getArgBoolean(args, 'noBrowser') !== true && isInteractive(config.nonInteractive)) openBrowser(url);
      return;
    }

    if (config.output !== 'json') process.stdout.write(`${url}\n`);
    if (getArgBoolean(args, 'noBrowser') !== true && isInteractive(config.nonInteractive)) openBrowser(url);
    const laneId = await waitForBrowserCompletion(
      config,
      async () => (await api.botsBuilderGet(workspaceId, session.builderId)).committedBotId,
      {
        waitingFor: 'the lane to be created',
        startHint: `Create the lane in the builder: ${url}`,
        interruptHint: 'Check later with `polylane lane list`.',
        timeoutMs: WAIT_MS,
      }
    );
    if (!laneId) {
      throw new CLIError(
        'The lane is not created yet: the draft is waiting in the builder',
        ExitCode.PENDING,
        `Create it at ${url}\nthen: polylane lane list`
      );
    }
    formatOutput(config, await api.botsGet(workspaceId, laneId));
  },
};
