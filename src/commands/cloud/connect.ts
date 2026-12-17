import type { Command } from '../../command';
import type { Config } from '../../config/schema';
import { PolylaneAPI } from '../../generated/client';
import { formatOutput } from '../../output/formatter';
import {
  requireWorkspace,
  getArgString,
  getArgBoolean,
  promptChoice,
  canWaitForBrowser,
  waitForBrowserCompletion,
  startBackgroundCompletion,
  cliConnectUrl,
  runSteps,
  textStep,
  choiceStep,
  secretStep,
  SKIPPED,
  type WizardStep,
} from '../helpers';
import { buildCloudflareTokenUrl } from './cloudflare-token-url';
import { connectGcp } from './gcp-connect';
import { connectAzure } from './azure-connect';
import { ensureCloudAccountCapacity } from '../../billing/cloud-capacity';
import type { CloudAccount } from '../../generated/types';
import { isApiError } from '../../errors/api';
import { CLIError } from '../../errors/base';
import { ExitCode } from '../../errors/codes';
import { openBrowser } from '../../utils/browser';
import { isInteractive } from '../../utils/env';
import {
  BACK,
  cancel,
  note,
  promptSelectOrBack,
  promptConfirmOrBack,
  promptPasswordOrBack,
  promptTextOrBack,
} from '../../utils/prompt';

type ConnectBody = Parameters<PolylaneAPI['cloudAccountsConnect']>[0];

type Provider =
  | 'aws'
  | 'gcp'
  | 'azure'
  | 'cloudflare'
  | 'vercel'
  | 'fly'
  | 'render'
  | 'railway'
  | 'planetscale'
  | 'supabase'
  | 'modal'
  | 'convex'
  | 'clickhouse'
  | 'turso'
  | 'neon'
  | 'triggerdev'
  | 'kubernetes';

export const PROVIDER_OPTIONS: Array<{ value: Provider; label: string; hint: string }> = [
  { value: 'aws', label: 'AWS', hint: 'deploys a read-only CloudFormation stack (browser)' },
  { value: 'gcp', label: 'Google Cloud', hint: 'runs an Infrastructure Manager setup script (gcloud)' },
  { value: 'azure', label: 'Azure', hint: 'deploys an Azure Lighthouse template in the Azure portal (browser)' },
  { value: 'cloudflare', label: 'Cloudflare', hint: 'account API token' },
  { value: 'vercel', label: 'Vercel', hint: 'install the Vercel integration (browser)' },
  { value: 'fly', label: 'Fly.io', hint: 'API token' },
  { value: 'render', label: 'Render', hint: 'API key' },
  { value: 'railway', label: 'Railway', hint: 'workspace or account token' },
  { value: 'planetscale', label: 'PlanetScale', hint: 'authorize in the browser, or a service token' },
  { value: 'supabase', label: 'Supabase', hint: 'authorize in the browser' },
  { value: 'modal', label: 'Modal', hint: 'token ID + secret' },
  { value: 'convex', label: 'Convex', hint: 'team access token' },
  { value: 'clickhouse', label: 'ClickHouse', hint: 'API key ID + secret' },
  { value: 'turso', label: 'Turso', hint: 'platform API token' },
  { value: 'neon', label: 'Neon', hint: 'API key' },
  { value: 'triggerdev', label: 'Trigger.dev', hint: 'environment API key' },
  { value: 'kubernetes', label: 'Kubernetes', hint: 'in-cluster agent, installed with Helm (console)' },
];

// Same region list the console offers; the flag accepts any region so accounts
// in regions not listed here are not locked out. The API takes a list, or null
// for every region enabled on the account (including regions enabled later).
const AWS_ALL_REGIONS = 'all';

export function parseAwsRegions(value: string): string[] | null {
  const regions = value
    .split(',')
    .map((r) => r.trim())
    .filter((r) => r.length > 0);
  const hint = 'Pass one or more AWS regions (e.g. --region us-east-1,eu-west-1) or --region all';
  if (regions.length === 0) {
    throw new CLIError(`Invalid value for --region: "${value}"`, ExitCode.USAGE, hint);
  }
  const all = regions.some((r) => r.toLowerCase() === AWS_ALL_REGIONS);
  if (all && regions.length > 1) {
    throw new CLIError(`Invalid value for --region: "${value}" mixes "all" with specific regions`, ExitCode.USAGE, hint);
  }
  return all ? null : regions;
}

export function parseAwsAccountId(value: string): string {
  const accountId = value.trim();
  if (!/^\d{12}$/.test(accountId)) {
    throw new CLIError(
      `Invalid 12-digit AWS account ID: "${value}"`,
      ExitCode.USAGE,
      'Pass the 12-digit AWS account ID, for example --account 123456789012'
    );
  }
  return accountId;
}

const AWS_REGIONS = [
  { value: AWS_ALL_REGIONS, label: 'All regions (every region enabled on the account, now and later)' },
  { value: 'us-east-1', label: 'us-east-1 (N. Virginia)' },
  { value: 'us-east-2', label: 'us-east-2 (Ohio)' },
  { value: 'us-west-1', label: 'us-west-1 (N. California)' },
  { value: 'us-west-2', label: 'us-west-2 (Oregon)' },
  { value: 'eu-central-1', label: 'eu-central-1 (Frankfurt)' },
  { value: 'eu-west-1', label: 'eu-west-1 (Ireland)' },
  { value: 'eu-west-2', label: 'eu-west-2 (London)' },
  { value: 'ap-south-1', label: 'ap-south-1 (Mumbai)' },
  { value: 'ap-southeast-1', label: 'ap-southeast-1 (Singapore)' },
  { value: 'ap-southeast-2', label: 'ap-southeast-2 (Sydney)' },
  { value: 'ap-northeast-1', label: 'ap-northeast-1 (Tokyo)' },
  { value: 'ca-central-1', label: 'ca-central-1 (Central)' },
  { value: 'eu-north-1', label: 'eu-north-1 (Stockholm)' },
  { value: 'sa-east-1', label: 'sa-east-1 (São Paulo)' },
];

// A completed handoff is only counted as connected when the account actually
// showed up — neither a timed-out wait nor a stack that is still creating may
// look like a success to the caller's exit code. 'pending' is the background
// AWS path only: the stack launch went through but the account has not
// arrived by the time the session ends, so the command exits PENDING after
// telling the user how to check.
export type HandoffOutcome = 'connected' | 'timeout';
export type ConnectOutcome = HandoffOutcome | 'pending';

export function connectExitCode(
  outcome: ConnectOutcome | null,
  awsOutcome:
    | Extract<ConnectOutcome, 'connected' | 'pending'>
    | ReadonlyArray<Extract<ConnectOutcome, 'connected' | 'pending'>>
    | null
): ExitCode {
  if (outcome === 'timeout') return ExitCode.GENERAL;
  if (outcome === 'pending') return ExitCode.PENDING;
  const awsOutcomes = Array.isArray(awsOutcome) ? awsOutcome : awsOutcome === null ? [] : [awsOutcome];
  if (awsOutcomes.includes('pending')) return ExitCode.PENDING;
  return ExitCode.SUCCESS;
}

export interface AccountSnapshot {
  existing: CloudAccount[];
}

export interface AccountBaseline extends AccountSnapshot {
  check: () => Promise<CloudAccount[] | null>;
}

// Baseline the accounts of one provider: what already exists (for the
// already-connected short-circuit) plus a poller that spots the ones the
// browser flow creates — or updates, when it's a reconnect.
export async function accountBaseline(
  api: PolylaneAPI,
  workspaceId: string,
  provider: Provider
): Promise<AccountBaseline> {
  const before = await api.cloudAccountsList(workspaceId, { provider, perPage: 100 });
  const seen = new Map(before.items.map((a) => [a.id, a.updated ?? '']));
  const check = async (): Promise<CloudAccount[] | null> => {
    const current = await api.cloudAccountsList(workspaceId, { provider, perPage: 100 });
    const fresh = current.items.filter((a) => !seen.has(a.id) || seen.get(a.id) !== (a.updated ?? ''));
    return fresh.length > 0 ? fresh : null;
  };
  return { existing: before.items, check };
}

export function accountCheckForAwsId(
  baseline: AccountSnapshot,
  accountId: string,
  listCurrent: () => Promise<CloudAccount[]>
): () => Promise<CloudAccount[] | null> {
  const seen = new Map(
    baseline.existing
      .filter((account) => account.account === accountId)
      .map((account) => [account.id, account.updated ?? ''])
  );
  return async (): Promise<CloudAccount[] | null> => {
    const current = (await listCurrent()).filter((account) => account.account === accountId);
    const fresh = current.filter((account) => !seen.has(account.id) || seen.get(account.id) !== (account.updated ?? ''));
    return fresh.length > 0 ? fresh : null;
  };
}

export function connectedAwsAccountsForId(existing: CloudAccount[], accountId: string): CloudAccount[] {
  return existing.filter((account) => account.account === accountId);
}

export type AwsSubmissionPreparation =
  | { kind: 'pending' }
  | { kind: 'connected'; accounts: CloudAccount[] }
  | { kind: 'submit'; baseline: AccountSnapshot };

export async function prepareAwsSubmission(
  accountId: string,
  reconnect: boolean,
  waits: AwsStackWaits,
  listCurrent: () => Promise<CloudAccount[]>
): Promise<AwsSubmissionPreparation> {
  if (waits.has(accountId)) return { kind: 'pending' };
  const existing = await listCurrent();
  const matchingExisting = connectedAwsAccountsForId(existing, accountId);
  if (!reconnect && matchingExisting.length > 0) return { kind: 'connected', accounts: matchingExisting };
  return {
    kind: 'submit',
    baseline: { existing },
  };
}

export function useAwsBackgroundPicker(config: Config, interactivePicker: boolean): boolean {
  return interactivePicker && !config.dryRun && config.output !== 'json';
}

function printAlreadyConnected(config: Config, name: string, accounts: CloudAccount[]): void {
  if (config.output === 'json') {
    formatOutput(config, { accounts });
    return;
  }
  process.stderr.write(`✓ ${name} is already connected.\n`);
  if (!config.quiet) {
    process.stderr.write('Re-run with --reconnect to go through the connect flow again.\n');
  }
}

async function confirmBrowserConnect(
  config: Config,
  check: (() => Promise<CloudAccount[] | null>) | null,
  label: string,
  opts: { startHint?: string; timeoutMs?: number; intervalMs?: number } = {}
): Promise<HandoffOutcome> {
  if (!check) {
    if (!config.quiet && config.output !== 'json') {
      process.stderr.write('\nAfter finishing in the browser, check with `polylane cloud list`.\n');
    }
    return 'connected';
  }
  const found = await waitForBrowserCompletion(config, check, {
    waitingFor: label,
    interruptHint: 'Check with `polylane cloud list`.',
    ...opts,
  });
  if (found) {
    for (const account of found) {
      process.stderr.write(`✓ Connected: ${accountLabel(account)}\n`);
    }
    return 'connected';
  }
  process.stderr.write('Timed out waiting — the connection has not shown up yet. Check with `polylane cloud list`.\n');
  return 'timeout';
}

function accountLabel(account: CloudAccount): string {
  const detail = [account.account, account.region].filter(Boolean).join(', ');
  return `${account.alias || account.account}${detail ? ` (${detail})` : ''}`;
}

const AWS_WAIT_INTERVAL_MS = 5_000;
const AWS_CHECK_HINT = 'Check with `polylane cloud list`.';

export interface AwsStackWait {
  accountId: string;
  pending: () => boolean;
  flush: () => void;
  stop: () => Extract<ConnectOutcome, 'connected' | 'pending'>;
}

// The picker flow hands each CloudFormation deploy to one of these instead of
// blocking on it. Polling stays silent while a prompt is active, flush() prints
// the transition between prompts, and stop() makes Done immediate.
export function startAwsStackWait(
  accountId: string,
  check: () => Promise<CloudAccount[] | null>,
  opts: { intervalMs?: number } = {}
): AwsStackWait {
  const intervalMs = opts.intervalMs ?? AWS_WAIT_INTERVAL_MS;
  const background = startBackgroundCompletion(check, intervalMs);
  let reported: 'connected' | 'pending' | null = null;
  const reportConnected = (accounts: CloudAccount[]): 'connected' => {
    reported = 'connected';
    for (const account of accounts) {
      process.stderr.write(`✓ AWS connected: ${accountLabel(account)}\n`);
    }
    return 'connected';
  };
  return {
    accountId,
    pending: () => reported === null && background.peek() === null,
    flush: (): void => {
      if (reported !== null) return;
      const found = background.peek();
      if (found) reportConnected(found);
    },
    stop: (): 'connected' | 'pending' => {
      if (reported !== null) return reported;
      background.stop();
      const already = background.peek();
      if (already) return reportConnected(already);
      reported = 'pending';
      return 'pending';
    },
  };
}

export class AwsStackWaits {
  private readonly waits = new Map<string, AwsStackWait>();
  private submitted = 0;

  add(wait: AwsStackWait): boolean {
    if (this.waits.has(wait.accountId)) {
      wait.stop();
      return false;
    }
    this.waits.set(wait.accountId, wait);
    this.submitted += 1;
    return true;
  }

  hasSubmitted(): boolean {
    return this.submitted > 0;
  }

  has(accountId: string): boolean {
    const wait = this.waits.get(accountId);
    if (!wait) return false;
    wait.flush();
    if (wait.pending()) return true;
    this.waits.delete(accountId);
    return false;
  }

  flush(): void {
    for (const [accountId, wait] of this.waits) {
      wait.flush();
      if (!wait.pending()) this.waits.delete(accountId);
    }
  }

  pendingAccountIds(): string[] {
    return [...this.waits.keys()];
  }

  printPendingStatus(): void {
    const pending = this.pendingAccountIds();
    if (pending.length > 0) process.stderr.write(`AWS pending: ${pending.join(', ')}\n`);
  }

  finish(): Array<Extract<ConnectOutcome, 'connected' | 'pending'>> {
    this.flush();
    const outcomes: Array<Extract<ConnectOutcome, 'connected' | 'pending'>> = [];
    for (const [accountId, wait] of this.waits) {
      const outcome = wait.stop();
      outcomes.push(outcome);
      if (outcome === 'pending') {
        process.stderr.write(
          `AWS account ${accountId} is still connecting — the CloudFormation stack has not shown up yet.\n` +
            `Check ${accountId}: \`polylane cloud list\` (look for account ${accountId})\n` +
            `Retry ${accountId}: \`polylane cloud connect --provider aws --account ${accountId}\`\n`
        );
      }
    }
    this.waits.clear();
    return outcomes;
  }
}

type ConnectResult = Awaited<ReturnType<PolylaneAPI['cloudAccountsConnect']>>;

export function printConnectSuccess(config: Config, result: ConnectResult): void {
  if (config.output === 'json' || !('accounts' in result)) {
    formatOutput(config, result);
    return;
  }
  for (const account of result.accounts) {
    process.stderr.write(`✓ Connected: ${accountLabel(account)}\n`);
  }
  for (const failure of result.failures) {
    process.stderr.write(`Couldn't connect ${failure.account}: ${failure.response ?? failure.message}\n`);
  }
}

// Explicitly typed literals (no conditional spread) so a misspelled field is
// a TS2561 instead of a silently dropped narrowing.
export function buildRailwayConnectBody(
  workspaceId: string,
  token: string,
  railwayWorkspaceId?: string
): Extract<ConnectBody, { provider: 'railway' }> {
  return railwayWorkspaceId === undefined
    ? { workspaceId, provider: 'railway', token }
    : { workspaceId, provider: 'railway', token, railwayWorkspaceIds: [railwayWorkspaceId] };
}

const TURSO_ORGANIZATION_HINT =
  'List your organizations with `turso org list`, or check the switcher in the Turso dashboard (https://app.turso.tech).';

// A Turso platform API token carries the permissions of the account that
// minted it, so it can reach every organization that account belongs to. The
// API refuses to guess (400) when there is more than one; pick the
// organization here and retry instead of surfacing a dead end.
export async function connectTurso(
  config: Config,
  api: PolylaneAPI,
  body: Extract<ConnectBody, { provider: 'turso' }>
): Promise<typeof BACK | ConnectResult> {
  try {
    return await api.cloudAccountsConnect(body);
  } catch (err) {
    if (
      !isApiError(err) ||
      err.status !== 400 ||
      body.organization !== undefined ||
      !/multiple turso organizations/i.test(err.message)
    ) {
      throw err;
    }
    if (!isInteractive(config.nonInteractive)) {
      throw new CLIError(
        err.message,
        ExitCode.USAGE,
        `Pass --organization <slug>.\n${TURSO_ORGANIZATION_HINT}`
      );
    }
    note(`${err.message}\n${TURSO_ORGANIZATION_HINT}`, 'Turso organization');
    const picked = await promptTextOrBack(
      { nonInteractive: config.nonInteractive },
      'Turso organization slug',
      { validate: (v: string) => (v.trim() ? undefined : 'Required') }
    );
    if (picked === BACK) return BACK;
    return api.cloudAccountsConnect({ ...body, organization: picked.trim() });
  }
}

const NEON_ORGANIZATION_HINT = 'Organization IDs start with org- and are listed under Organization settings in the Neon Console.';

function metadataAccounts(
  metadata: Record<string, unknown> | undefined,
  key: 'accounts' | 'organizations'
): Array<{ id: string; name: string }> {
  const raw = metadata?.[key];
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((o: unknown) => {
    if (typeof o !== 'object' || o === null) return [];
    const { id, name } = o as { id?: unknown; name?: unknown };
    return typeof id === 'string' ? [{ id, name: typeof name === 'string' ? name : id }] : [];
  });
}

// A personal Neon key reaches every organization its user belongs to. The API
// refuses to guess (400) and lists the reachable organizations in the error
// metadata, so pick one here and retry instead of surfacing a dead end.
export async function connectNeon(
  config: Config,
  api: PolylaneAPI,
  body: Extract<ConnectBody, { provider: 'neon' }>
): Promise<typeof BACK | ConnectResult> {
  try {
    return await api.cloudAccountsConnect(body);
  } catch (err) {
    if (!isApiError(err) || err.status !== 400 || body.orgId !== undefined) throw err;
    const organizations = metadataAccounts(err.metadata, 'organizations');
    if (organizations.length === 0) throw err;
    if (!isInteractive(config.nonInteractive)) {
      throw new CLIError(
        err.message,
        ExitCode.USAGE,
        'Pass --org-id <id> with one of:\n' + organizations.map((o) => `  ${o.id}  ${o.name}`).join('\n')
      );
    }
    const picked = await promptSelectOrBack<string>(
      { nonInteractive: config.nonInteractive },
      'This key can access more than one organization. Select the one to connect.',
      organizations.map((o) => ({ value: o.id, label: o.name, hint: o.id }))
    );
    if (picked === BACK) return BACK;
    return api.cloudAccountsConnect({ ...body, orgId: picked });
  }
}

// Railway also returns the reachable workspaces when the token reaches more
// than one. Select one and retry, as for the other account-scoped tokens.
export async function connectRailway(
  config: Config,
  api: PolylaneAPI,
  body: Extract<ConnectBody, { provider: 'railway' }>
): Promise<typeof BACK | ConnectResult> {
  try {
    return await api.cloudAccountsConnect(body);
  } catch (err) {
    if (!isApiError(err) || err.status !== 400 || body.railwayWorkspaceIds !== undefined) throw err;
    const workspaces = metadataAccounts(err.metadata, 'accounts');
    if (workspaces.length === 0) throw err;
    if (!isInteractive(config.nonInteractive)) {
      throw new CLIError(
        err.message,
        ExitCode.USAGE,
        'Pass --railway-workspace <id> with one of:\n' + workspaces.map((w) => `  ${w.id}  ${w.name}`).join('\n')
      );
    }
    const picked = await promptSelectOrBack<string>(
      { nonInteractive: config.nonInteractive },
      'This token can access more than one Railway workspace. Select the one to connect.',
      workspaces.map((w) => ({ value: w.id, label: w.name, hint: w.id }))
    );
    if (picked === BACK) return BACK;
    return api.cloudAccountsConnect({ ...body, railwayWorkspaceIds: [picked] });
  }
}

const TRIGGERDEV_INSTRUCTIONS =
  'In the Trigger.dev environment you want to monitor, open API Keys and create a key with the "No restrictions" access preset. The API refuses every other preset. A prod key connects production and a staging key connects staging, each as its own account.';

const TRIGGERDEV_HEADLESS_HINT =
  `${TRIGGERDEV_INSTRUCTIONS}\n` + 'Then re-run:\npolylane cloud connect --provider triggerdev --api-key <key>';

async function openOrPrintInstallUrl(config: Config, url: string, label: string, noBrowser: boolean): Promise<void> {
  if (config.output === 'json') {
    formatOutput(config, { url });
    return;
  }
  const shouldOpen = !noBrowser && isInteractive(config.nonInteractive);
  if (shouldOpen) {
    if (!config.quiet) {
      process.stderr.write(`Opening ${label} in your browser…\n`);
      process.stderr.write("If it doesn't open, use this URL:\n");
    }
    process.stdout.write(url + '\n');
    openBrowser(url);
  } else {
    if (!config.quiet) {
      process.stderr.write(`Open this URL to connect ${label}:\n`);
    }
    process.stdout.write(url + '\n');
  }
}

// Vercel, PlanetScale and Supabase complete in the browser: the flow enters
// via the console's /cli/connect page (which ends the journey on its "go back
// to your terminal" page) while the CLI waits for the account to appear.
// When the provider is already connected, succeed without opening a browser —
// only an explicit --reconnect takes the wait-for-update path.
async function browserConnect(
  config: Config,
  api: PolylaneAPI,
  workspaceId: string,
  provider: 'vercel' | 'planetscale' | 'supabase',
  name: string,
  label: string,
  noBrowser: boolean,
  reconnect: boolean
): Promise<HandoffOutcome> {
  const baseline = config.dryRun ? null : await accountBaseline(api, workspaceId, provider);
  if (baseline && !reconnect && baseline.existing.length > 0) {
    printAlreadyConnected(config, name, baseline.existing);
    return 'connected';
  }
  const check = canWaitForBrowser(config) && baseline ? baseline.check : null;
  await openOrPrintInstallUrl(config, cliConnectUrl(config, provider, workspaceId, reconnect), label, noBrowser);
  return confirmBrowserConnect(config, check, `${label} to connect`);
}

// Where to create the token when this terminal cannot open a browser. The
// pre-filled creation URL is ~13KB (the permission list rides in a query
// param), so it is never printed — the console's connect screen carries the
// same link, and the short dashboard URL covers doing it fully by hand.
const CLOUDFLARE_MANUAL_STEPS =
  'Create the token from any machine with a browser:\n' +
  '- Easiest: open your Polylane console > Settings > Clouds > Connect >\n' +
  '  Cloudflare — its create-token link opens Cloudflare with the\n' +
  '  permissions pre-filled. Create it as-is.\n' +
  '- By hand: open https://dash.cloudflare.com/?to=/:account/api-tokens and\n' +
  '  create a custom token with Read access for the account and its zones,\n' +
  '  plus Edit on Notifications and Workers Observability.\n' +
  'Then come back and paste the token here.';

const CLOUDFLARE_HEADLESS_HINT =
  'Create a token from your Polylane console (Settings > Clouds > Connect > Cloudflare — the create-token link comes pre-filled), then re-run:\n' +
  'polylane cloud connect --provider cloudflare --token <token>';

// Token creation happens in-flow: the CLI opens Cloudflare's account API
// token screen pre-filled with the read-only token, waits for the paste, and
// never routes through the docs site. secretStep is not reusable here because
// it prints its link everywhere it appears — this URL must only ever be
// handed to a browser.
function cloudflareTokenStep(
  config: Config,
  args: Record<string, unknown>,
  noBrowser: boolean,
  set: (value: string) => void
): WizardStep {
  return async () => {
    const fromFlag = getArgString(args, 'token');
    if (fromFlag !== undefined) {
      set(fromFlag);
      return SKIPPED;
    }
    if (!isInteractive(config.nonInteractive)) {
      throw new CLIError('Missing required flag: --token', ExitCode.USAGE, CLOUDFLARE_HEADLESS_HINT);
    }
    const ctx = { nonInteractive: config.nonInteractive };
    note(
      'Polylane connects to Cloudflare with an account API token that reads\n' +
        'your account and edits only Notifications and Workers Observability,\n' +
        'so Polylane can send Workers issues and alerts to itself.\n' +
        'The CLI can open Cloudflare with the token pre-filled: create it as-is\n' +
        '(nothing to edit) and paste it here.\n' +
        'You must be a Super Administrator on the Cloudflare account.',
      'Cloudflare API token'
    );
    let openIt = !noBrowser;
    if (!noBrowser) {
      const answer = await promptConfirmOrBack(ctx, 'Open Cloudflare in your browser to create the token?', true);
      if (answer === BACK) return BACK;
      openIt = answer;
    }
    if (openIt) {
      process.stderr.write('Opening your browser to create the token… paste it here when done.\n');
      openBrowser(buildCloudflareTokenUrl({ readOnly: true }));
      // openBrowser is best-effort and the pre-filled URL must never be
      // printed, so a silent spawn failure would leave the paste prompt with
      // no way forward — always show the manual fallback too.
      note(CLOUDFLARE_MANUAL_STEPS, "If the browser didn't open");
    } else {
      note(CLOUDFLARE_MANUAL_STEPS, 'No browser on this machine');
    }
    const value = await promptPasswordOrBack(ctx, 'Cloudflare API token (paste it here)');
    if (value === BACK) return BACK;
    set(value);
    return;
  };
}

// Each wizard step can go back to the previous one; backing out of the first
// returns BACK to re-open provider selection. `background` is set by the
// interactive picker flow (the one the installer drives): AWS then returns an
// AwsStackWait instead of blocking on the CloudFormation deploy.
async function connectProvider(
  config: Config,
  api: PolylaneAPI,
  args: Record<string, unknown>,
  workspaceId: string,
  provider: Provider,
  noBrowser: boolean,
  background: boolean,
  awsWaits: AwsStackWaits
): Promise<typeof BACK | ConnectOutcome | AwsStackWait> {
  const ctx = { nonInteractive: config.nonInteractive };
  const reconnect = getArgBoolean(args, 'reconnect') === true;

  // --- Browser flows: setup completes in the browser, then the CLI waits
  // for the account to appear so the session ends with a result ---
  if (provider === 'vercel') {
    return browserConnect(config, api, workspaceId, 'vercel', 'Vercel', 'the Vercel integration', noBrowser, reconnect);
  }
  if (provider === 'supabase') {
    return browserConnect(config, api, workspaceId, 'supabase', 'Supabase', 'your Supabase organization', noBrowser, reconnect);
  }
  if (provider === 'planetscale') {
    // Service-token flags take the direct path; otherwise authorize in the
    // browser like the console.
    const tokenId = getArgString(args, 'tokenId');
    const token = getArgString(args, 'token');
    const organization = getArgString(args, 'organization');
    if (tokenId === undefined && token === undefined && organization === undefined) {
      return browserConnect(config, api, workspaceId, 'planetscale', 'PlanetScale', 'your PlanetScale organization', noBrowser, reconnect);
    }
    if (!tokenId || !token || !organization) {
      throw new CLIError(
        'PlanetScale service-token connect needs --token-id, --token and --organization',
        ExitCode.USAGE,
        'Create a service token at https://app.planetscale.com/~/settings/service-tokens with organization access read_organization and, for all databases, read_database and read_branch. Or pass none of the flags to authorize in the browser instead.'
      );
    }
    const result = await api.cloudAccountsConnect({ workspaceId, provider: 'planetscale', tokenId, token, organization });
    printConnectSuccess(config, result);
    return 'connected';
  }
  if (provider === 'turso') {
    let token = '';
    const ok = await runSteps([
      secretStep(
        config,
        args,
        'token',
        '--token',
        {
          message: 'Turso platform API token',
          instructions:
            'In Turso, open Account settings > API Tokens and mint a platform API token, or run "turso auth api-tokens mint polylane" from the Turso CLI. Platform API tokens are different from database auth tokens; they carry the permissions of the account that minted them, and Polylane only reads organization, group, and database metadata during sync.',
          link: 'https://app.turso.tech/settings/api-tokens',
          linkLabel: 'Create token',
        },
        (v) => {
          token = v;
        }
      ),
    ]);
    if (!ok) return BACK;
    const organization = getArgString(args, 'organization');
    const result = await connectTurso(config, api, {
      workspaceId,
      provider: 'turso',
      token,
      ...(organization !== undefined ? { organization } : {}),
    });
    if (result === BACK) return BACK;
    printConnectSuccess(config, result);
    return 'connected';
  }
  if (provider === 'gcp') {
    return connectGcp(config, api, args, workspaceId);
  }
  if (provider === 'azure') {
    return connectAzure(config, api, args, workspaceId, noBrowser);
  }
  if (provider === 'neon') {
    const orgIdFlag = getArgString(args, 'orgId');
    if (orgIdFlag !== undefined && orgIdFlag.trim().length === 0) {
      throw new CLIError('Invalid value for --org-id: ""', ExitCode.USAGE, NEON_ORGANIZATION_HINT);
    }
    let token = '';
    const ok = await runSteps([
      secretStep(
        config,
        args,
        'token',
        '--token',
        {
          message: 'Neon API key',
          instructions:
            'Open API keys in the Neon Console and choose Create new API key. A personal key reaches every organization you belong to, and you pick the organization next. For a key that reaches one organization only, create it under Organization settings, API keys. The key starts with napi_. Polylane reads your projects, branches, computes and databases; investigations can run read-only queries on a branch when you ask for them.',
          link: 'https://console.neon.tech/app/settings#api-keys',
          linkLabel: 'Open Neon API keys',
        },
        (v) => {
          token = v;
        }
      ),
    ]);
    if (!ok) return BACK;
    const orgId = orgIdFlag?.trim();
    const result = await connectNeon(config, api, {
      workspaceId,
      provider: 'neon',
      token,
      ...(orgId !== undefined ? { orgId } : {}),
    });
    if (result === BACK) return BACK;
    printConnectSuccess(config, result);
    return 'connected';
  }
  if (provider === 'triggerdev') {
    if (!isInteractive(config.nonInteractive) && getArgString(args, 'apiKey') === undefined) {
      throw new CLIError('Missing required flag: --api-key', ExitCode.USAGE, TRIGGERDEV_HEADLESS_HINT);
    }
    let apiKey = '';
    const ok = await runSteps([
      secretStep(
        config,
        args,
        'apiKey',
        '--api-key',
        {
          message: 'Trigger.dev environment API key',
          instructions: TRIGGERDEV_INSTRUCTIONS,
          link: 'https://cloud.trigger.dev',
          linkLabel: 'Open Trigger.dev',
        },
        (v) => {
          apiKey = v;
        }
      ),
    ]);
    if (!ok) return BACK;
    const result = await api.cloudAccountsConnect({ workspaceId, provider: 'triggerdev', apiKey });
    printConnectSuccess(config, result);
    return 'connected';
  }
  if (provider === 'kubernetes') {
    // The kubeconfig upload no longer exists in the API: Kubernetes connects
    // through the in-cluster Polylane agent, which registers itself and opens
    // an outbound tunnel, so there is nothing to paste here. Hand off to the
    // console's Helm install and wait for the cluster to appear.
    const docsUrl = 'https://docs.polylane.com/integrations/kubernetes';
    const baseline = config.dryRun ? null : await accountBaseline(api, workspaceId, 'kubernetes');
    if (baseline && !reconnect && baseline.existing.length > 0) {
      printAlreadyConnected(config, 'Kubernetes', baseline.existing);
      return 'connected';
    }
    if (config.output === 'json') {
      formatOutput(config, { url: docsUrl });
      return 'connected';
    }
    const check = canWaitForBrowser(config) && baseline ? baseline.check : null;
    note(
      [
        'Kubernetes connects through the in-cluster Polylane agent: install it with Helm and it registers itself and opens an outbound tunnel. No kubeconfig or token to paste.',
        'Get the Helm command from your console: Settings > Clouds > Connect > Kubernetes.',
        `Docs: ${docsUrl}`,
      ].join('\n'),
      'Connect Kubernetes'
    );
    return confirmBrowserConnect(config, check, 'the agent to register (run the Helm install now)', {
      startHint: 'Run the Helm install from your console, then come back to this terminal.',
      timeoutMs: 15 * 60_000,
      intervalMs: 5_000,
    });
  }

  let body: ConnectBody;
  let awsBaseline: AccountSnapshot | null = null;
  let awsAccountId: string | null = null;
  if (provider === 'aws') {
    let account = '';
    let regions: string[] | null = null;
    let subscribeToAlarms = getArgBoolean(args, 'subscribeAlarms') === true;
    const ok = await runSteps([
      textStep(config, args, 'account', 'AWS account ID (12 digits)', '--account', (v) => {
        account = v;
      }),
      choiceStep(config, args, 'region', '--region', 'AWS regions to scan', AWS_REGIONS, (v) => {
        regions = parseAwsRegions(v);
      }),
      async () => {
        if (
          getArgBoolean(args, 'subscribeAlarms') === true ||
          getArgString(args, 'account') !== undefined ||
          !isInteractive(config.nonInteractive)
        ) {
          return SKIPPED;
        }
        const answer = await promptConfirmOrBack(
          ctx,
          'Investigate alarms? (Polylane subscribes to all CloudWatch alarms in this account and investigates them when they fire)',
          true
        );
        if (answer === BACK) return BACK;
        subscribeToAlarms = answer;
        return;
      },
    ]);
    if (!ok) return BACK;
    awsAccountId = parseAwsAccountId(account);
    if (!config.dryRun) {
      const preparation = await prepareAwsSubmission(awsAccountId, reconnect, awsWaits, async () => {
        const current = await api.cloudAccountsList(workspaceId, { provider: 'aws', perPage: 100 });
        return current.items;
      });
      if (preparation.kind === 'pending') {
        process.stderr.write(`AWS account ${awsAccountId} is already pending — finish its CloudFormation stack or pick Done.\n`);
        return BACK;
      }
      if (preparation.kind === 'connected') {
        printAlreadyConnected(config, 'AWS', preparation.accounts);
        return 'connected';
      }
      awsBaseline = preparation.baseline;
    }
    const createMonitoringAlarms = getArgBoolean(args, 'createAlarms') === true;
    body = {
      workspaceId,
      provider: 'aws',
      account: awsAccountId,
      regions,
      ...(createMonitoringAlarms ? { createMonitoringAlarms } : {}),
      ...(subscribeToAlarms ? { subscribeToAlarms } : {}),
    };
  } else if (provider === 'cloudflare') {
    // Always read-only: that is what both console connect surfaces send, and
    // the pre-filled URL mints a token with every write downgraded to read. A
    // broader token pasted here would be stored under a read-only label it
    // does not have, and every write for the account would then be refused
    // with no way to re-enable it.
    let token = '';
    const ok = await runSteps([
      cloudflareTokenStep(config, args, noBrowser, (v) => {
        token = v;
      }),
    ]);
    if (!ok) return BACK;
    body = { workspaceId, provider: 'cloudflare', token, readOnly: true };
  } else if (provider === 'fly') {
    let token = '';
    const ok = await runSteps([
      secretStep(
        config,
        args,
        'token',
        '--token',
        {
          message: 'Fly.io API token',
          instructions:
            'In the Fly.io dashboard, pick your organization, then Tokens, and create an org token. An org token is needed for image rollback remediation; a read-only token ("fly tokens create readonly -o <org>") covers sync and metrics only. Paste the whole value, including the leading "FlyV1 " prefix.',
          link: 'https://fly.io/dashboard',
          linkLabel: 'Open Fly.io dashboard',
        },
        (v) => {
          token = v;
        }
      ),
    ]);
    if (!ok) return BACK;
    body = { workspaceId, provider: 'fly', token };
  } else if (provider === 'render') {
    let apiKey = '';
    const ok = await runSteps([
      secretStep(
        config,
        args,
        'apiKey',
        '--api-key',
        {
          message: 'Render API key',
          instructions:
            'Create a new API key in your Render account settings. Render keys have no scopes; the key acts as you in every workspace you belong to. Create it from an account with the Developer or Admin role (Viewer and Contributor cannot read env vars or connection strings). Starts with rnd_ and is shown only once.',
          link: 'https://dashboard.render.com/u/settings?add-api-key',
          linkLabel: 'Create API key',
        },
        (v) => {
          apiKey = v;
        }
      ),
    ]);
    if (!ok) return BACK;
    body = { workspaceId, provider: 'render', apiKey };
  } else if (provider === 'railway') {
    // The console connects Railway via OAuth; the CLI takes the token path
    // the same API accepts, mirroring the Fly branch.
    const railwayWorkspaceFlag = getArgString(args, 'railwayWorkspace');
    if (railwayWorkspaceFlag !== undefined && railwayWorkspaceFlag.trim().length === 0) {
      throw new CLIError(
        'Invalid value for --railway-workspace: ""',
        ExitCode.USAGE,
        'Pass a Railway workspace ID. Omit the flag only when the token reaches exactly one workspace.'
      );
    }
    let token = '';
    let railwayWorkspaceId = railwayWorkspaceFlag?.trim();
    const ok = await runSteps([
      secretStep(
        config,
        args,
        'token',
        '--token',
        {
          message: 'Railway token',
          instructions:
            'In Railway, open Account Settings > Tokens and create a token. Select your workspace to scope the token to it, or leave it unscoped for an account token that covers every workspace you can access. Railway tokens have no permission options. Polylane connects the only workspace the token can reach. If the token reaches more than one, select one with the next step or --railway-workspace.',
          link: 'https://railway.com/account/tokens',
          linkLabel: 'Create Railway token',
        },
        (v) => {
          token = v;
        }
      ),
      async () => {
        if (railwayWorkspaceFlag !== undefined || !isInteractive(config.nonInteractive)) return SKIPPED;
        const picked = await promptTextOrBack(
          { nonInteractive: config.nonInteractive },
          'Railway workspace ID to connect (leave empty only when the token reaches one workspace)',
          // clack's text prompt resolves to undefined on an empty submit unless
          // a defaultValue is given, and empty selects the only reachable
          // workspace here — make it an actual empty string. The
          // placeholder doubles as the submitted-frame rendering of that empty
          // answer (clack falls back to it, printing "undefined" otherwise).
          { defaultValue: '', placeholder: 'only reachable workspace' }
        );
        if (picked === BACK) return BACK;
        railwayWorkspaceId = picked.trim() === '' ? undefined : picked.trim();
        return;
      },
    ]);
    if (!ok) return BACK;
    body = buildRailwayConnectBody(workspaceId, token, railwayWorkspaceId);
  } else if (provider === 'convex') {
    let token = '';
    const ok = await runSteps([
      secretStep(
        config,
        args,
        'token',
        '--token',
        {
          message: 'Convex team access token',
          instructions:
            'In the Convex dashboard, open Team Settings > Access Tokens and create an access token. A team access token is scoped to exactly one team, so one token connects one team. Project-scoped tokens and deploy keys are rejected. Polylane only reads projects and deployments during sync; it never queries your tables.',
          link: 'https://dashboard.convex.dev/',
          linkLabel: 'Open Convex dashboard',
        },
        (v) => {
          token = v;
        }
      ),
    ]);
    if (!ok) return BACK;
    body = { workspaceId, provider: 'convex', token };
  } else if (provider === 'clickhouse') {
    let keyId = '';
    let keySecret = '';
    const ok = await runSteps([
      secretStep(
        config,
        args,
        'keyId',
        '--key-id',
        {
          message: 'ClickHouse Cloud key ID',
          instructions:
            'In the ClickHouse Cloud console, pick your organization and go to Organization > API Keys, then create a new API key with the read-only Developer role: Polylane only reads during sync. An API key belongs to exactly one organization. You get a key ID and a key secret, shown only once.',
          link: 'https://console.clickhouse.cloud/organizations',
          linkLabel: 'Create API key',
        },
        (v) => {
          keyId = v;
        }
      ),
      secretStep(
        config,
        args,
        'keySecret',
        '--key-secret',
        {
          message: 'ClickHouse Cloud key secret',
          instructions: 'Paste the key secret that came with the key ID.',
          link: 'https://console.clickhouse.cloud/organizations',
          linkLabel: 'Open ClickHouse Cloud',
        },
        (v) => {
          keySecret = v;
        }
      ),
    ]);
    if (!ok) return BACK;
    body = { workspaceId, provider: 'clickhouse', keyId, keySecret };
  } else {
    // modal
    let tokenId = '';
    let tokenSecret = '';
    const ok = await runSteps([
      secretStep(
        config,
        args,
        'tokenId',
        '--token-id',
        {
          message: 'Modal token ID',
          instructions:
            'Create a new token in your Modal settings; one token covers one workspace. Modal tokens have no scope picker and carry the creating account\'s access. On Team or Enterprise plans, create a Service User instead and give it the Viewer role on each environment. You get a token ID starting with ak- and a token secret starting with as-.',
          link: 'https://modal.com/settings/tokens',
          linkLabel: 'Create token',
        },
        (v) => {
          tokenId = v;
        }
      ),
      secretStep(
        config,
        args,
        'tokenSecret',
        '--token-secret',
        {
          message: 'Modal token secret',
          instructions: 'Paste the token secret (as-…) that came with the token ID.',
          link: 'https://modal.com/settings/tokens',
          linkLabel: 'Open Modal tokens',
        },
        (v) => {
          tokenSecret = v;
        }
      ),
    ]);
    if (!ok) return BACK;
    body = { workspaceId, provider: 'modal', tokenId, tokenSecret };
  }

  // AWS ends in the browser too (deploying the CloudFormation stack); the
  // snapshot refreshed immediately before submission lets the CLI wait for
  // this exact account without claiming another account's completion.
  const awsCheck =
    canWaitForBrowser(config) && awsBaseline && awsAccountId
      ? accountCheckForAwsId(awsBaseline, awsAccountId, async () => {
          const current = await api.cloudAccountsList(workspaceId, { provider: 'aws', perPage: 100 });
          return current.items;
        })
      : null;

  const result =
    provider === 'railway' && body.provider === 'railway'
      ? await connectRailway(config, api, body)
      : await api.cloudAccountsConnect(body);
  if (result === BACK) return BACK;

  // AWS returns a CloudFormation URL the user must open to deploy the stack.
  // Open it in the browser unless suppressed. In the picker flow the deploy
  // is watched in the background so the rest of the session isn't blocked;
  // an explicit --provider aws keeps the foreground wait for scripts.
  if (result.provider === 'aws') {
    if (awsAccountId === null) throw new Error('AWS connect completed without an account ID');
    await openOrPrintInstallUrl(config, result.url, 'the AWS CloudFormation stack', noBrowser);
    if (background && awsCheck) {
      process.stderr.write('\nAWS: CloudFormation stack creating — finish it in your browser.\n');
      if (!config.quiet) {
        process.stderr.write(`Polylane keeps checking in the background while you continue. ${AWS_CHECK_HINT}\n`);
      }
      return startAwsStackWait(awsAccountId, awsCheck);
    }
    return confirmBrowserConnect(config, awsCheck, 'the CloudFormation stack to deploy (usually a few minutes)', {
      timeoutMs: 15 * 60_000,
      intervalMs: AWS_WAIT_INTERVAL_MS,
    });
  }

  // All other providers return { accounts, failures } synchronously.
  printConnectSuccess(config, result);
  return 'connected';
}

export function needsCloudAccountCapacity(args: Record<string, unknown>): boolean {
  if (getArgBoolean(args, 'reconnect') === true) return false;
  return !(getArgString(args, 'provider') === 'azure' && getArgString(args, 'request') !== undefined);
}

export const cloudConnectCommand: Command = {
  name: 'cloud connect',
  description: `Connect a cloud account (${PROVIDER_OPTIONS.map((o) => o.label).join(', ')})`,
  operationId: 'cloud_accounts.connect',
  options: [
    {
      flag: '--provider <p>',
      description: `${PROVIDER_OPTIONS.map((o) => o.value).join(' | ')} (prompted if omitted)`,
      type: 'string',
    },
    // AWS
    { flag: '--account <id>', description: 'AWS 12-digit account ID', type: 'string' },
    { flag: '--region <regions>', description: 'AWS regions to scan, comma-separated (e.g. us-east-1,eu-west-1), or "all" for every enabled region', type: 'string' },
    { flag: '--create-alarms', description: 'AWS: create monitoring alarms', type: 'boolean' },
    { flag: '--subscribe-alarms', description: 'AWS: subscribe to existing CloudWatch alarms', type: 'boolean' },
    // Google Cloud
    { flag: '--project-id <id>', description: 'Google Cloud project ID (e.g. my-production-project)', type: 'string' },
    { flag: '--project-number <n>', description: 'Google Cloud project number (numeric, beside the project ID in project settings)', type: 'string' },
    { flag: '--no-investigate-alerts', description: 'Google Cloud: do not investigate Cloud Monitoring alerts in the project', type: 'boolean' },
    { flag: '--request <id>', description: 'Google Cloud: verify and connect a prepared setup (gcpconn_...) once its script has run; Azure: check a started connection (azureconn_...)', type: 'string' },
    // Azure
    { flag: '--no-alert-rules', description: 'Azure: do not allow Polylane to create Azure Monitor alert rules', type: 'boolean' },
    { flag: '--no-wait', description: 'Azure: print the deployment URL and the request ID, then exit without waiting', type: 'boolean' },
    // Cloudflare / Fly / Railway / PlanetScale / Convex / Turso / Neon
    { flag: '--token <token>', description: 'Cloudflare API token, Fly.io token, Railway token, PlanetScale service token, Convex team access token, Turso platform API token, or Neon API key', type: 'string' },
    { flag: '--org-id <id>', description: 'Neon: organization to connect (org-...), when the key reaches more than one', type: 'string' },
    { flag: '--railway-workspace <id>', description: 'Railway: workspace ID to connect (optional only when the token reaches one workspace)', type: 'string' },
    // Retired in 0.2.16: Cloudflare now always connects read-only, which is
    // what anyone passing this flag was asking for. Accepted and ignored for
    // one release so existing scripts do not start exiting 2 on an unknown
    // flag — delete this entry in 0.3.0.
    { flag: '--read-only', description: 'Deprecated: Cloudflare connects read-only either way; accepted and ignored', type: 'boolean' },
    // PlanetScale / Modal
    { flag: '--token-id <id>', description: 'PlanetScale service token ID, or Modal token ID', type: 'string' },
    { flag: '--token-secret <secret>', description: 'Modal token secret', type: 'string' },
    { flag: '--organization <org>', description: 'PlanetScale organization, or Turso organization slug', type: 'string' },
    // Render
    { flag: '--api-key <key>', description: 'Render API key, or Trigger.dev environment API key', type: 'string' },
    // ClickHouse
    { flag: '--key-id <id>', description: 'ClickHouse Cloud API key ID', type: 'string' },
    { flag: '--key-secret <secret>', description: 'ClickHouse Cloud API key secret', type: 'string' },
    { flag: '--no-browser', description: 'AWS / Azure / Vercel / PlanetScale / Supabase: print the URL instead of opening it; Cloudflare: show manual token-creation steps instead of opening the browser', type: 'boolean' },
    { flag: '--reconnect', description: 'AWS / Vercel / PlanetScale / Supabase / Kubernetes: run the connect flow even when the provider is already connected', type: 'boolean' },
  ],
  examples: [
    'polylane cloud connect',
    'polylane cloud connect --provider vercel',
    'polylane cloud connect --provider vercel --reconnect',
    'polylane cloud connect --provider cloudflare --token <token>',
    'polylane cloud connect --provider aws --account 123456789012 --region us-east-1,eu-west-1 --subscribe-alarms',
    'polylane cloud connect --provider aws --account 123456789012 --region all',
    'polylane cloud connect --provider gcp --project-id my-production-project --project-number 123456789012',
    'polylane cloud connect --provider gcp --request gcpconn_... --project-number 123456789012',
    'polylane cloud connect --provider azure',
    'polylane cloud connect --provider azure --no-alert-rules --no-wait',
    'polylane cloud connect --provider azure --request azureconn_...',
    'polylane cloud connect --provider render --api-key <key>',
    'polylane cloud connect --provider railway --token <token>',
    'polylane cloud connect --provider supabase',
    'polylane cloud connect --provider planetscale --token-id <id> --token <token> --organization <org>',
    'polylane cloud connect --provider modal --token-id ak-... --token-secret as-...',
    'polylane cloud connect --provider convex --token <token>',
    'polylane cloud connect --provider clickhouse --key-id <id> --key-secret <secret>',
    'polylane cloud connect --provider turso --token <token>',
    'polylane cloud connect --provider turso --token <token> --organization <slug>',
    'polylane cloud connect --provider neon --token napi_...',
    'polylane cloud connect --provider neon --token napi_... --org-id org-...',
    'polylane cloud connect --provider triggerdev --api-key <key>',
    'polylane cloud connect --provider kubernetes',
  ],
  async execute(config: Config, _flags, args: Record<string, unknown>): Promise<void> {
    const workspaceId = await requireWorkspace(config);
    const noBrowser = getArgBoolean(args, 'noBrowser') === true;
    // One more account has to fit the plan. At the limit the gate offers the
    // upgrade and, once it lands, the connect continues; a decline ends the
    // command with QUOTA so a driving script knows nothing failed. A
    // reconnect replaces an account and needs no room, and checking a started
    // Azure request adds none: the server checks room when it activates it.
    if (needsCloudAccountCapacity(args)) {
      const gate = await ensureCloudAccountCapacity(config, workspaceId, { noBrowser });
      if (gate === 'declined') {
        process.exitCode = ExitCode.QUOTA;
        return;
      }
      if (gate === 'pending') {
        process.exitCode = ExitCode.PENDING;
        return;
      }
    }
    const api = new PolylaneAPI(config);
    const providerFromFlag = getArgString(args, 'provider') !== undefined;
    const interactivePicker = !providerFromFlag && isInteractive(config.nonInteractive);
    const awsBackgroundPicker = useAwsBackgroundPicker(config, interactivePicker);

    // Provider selection restarts whenever the user backs out of the first
    // step of the chosen flow, so nothing is committed until a flow completes.
    // While an AWS CloudFormation deploy runs in the background the picker
    // stays open so other clouds can connect meanwhile; its transitions are
    // flushed between prompts and the session settles them before it ends.
    const awsWaits = new AwsStackWaits();
    for (;;) {
      awsWaits.flush();
      awsWaits.printPendingStatus();
      const exitLabel = awsWaits.hasSubmitted() ? 'Done' : 'Cancel';
      const provider: Provider | typeof BACK =
        !interactivePicker
          ? await promptChoice<Provider>(
              config,
              args,
              'provider',
              '--provider',
              'Which cloud do you want to connect?',
              PROVIDER_OPTIONS,
              { strict: true }
            )
          : await promptSelectOrBack<Provider>(
              { nonInteractive: config.nonInteractive },
              'Which cloud do you want to connect?',
              PROVIDER_OPTIONS,
              exitLabel
            );
      if (provider === BACK) break;
      const outcome = await connectProvider(config, api, args, workspaceId, provider, noBrowser, awsBackgroundPicker, awsWaits);
      if (outcome === BACK) {
        if (providerFromFlag) break;
        continue;
      }
      if (typeof outcome !== 'string') {
        awsWaits.add(outcome);
        continue;
      }
      if (awsBackgroundPicker && provider === 'aws') continue;
      process.exitCode = connectExitCode(outcome, awsWaits.finish());
      return;
    }
    if (awsWaits.hasSubmitted()) {
      process.exitCode = connectExitCode(null, awsWaits.finish());
      return;
    }
    cancel('Nothing connected.');
  },
};
