import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildRailwayConnectBody, connectRailway } from '../src/commands/cloud/connect';
import { mapApiError } from '../src/errors/api';
import { CLIError } from '../src/errors/base';
import { ExitCode } from '../src/errors/codes';
import type { Config } from '../src/config/schema';
import type { PolylaneAPI } from '../src/generated/client';

const config = { nonInteractive: true } as Config;
const body = buildRailwayConnectBody('ws_1', 'rw-token');
const MULTI_WORKSPACE = 'This Railway authorization can reach more than one workspace. Choose the workspaces to connect.';

function mockApi(connect: (body: unknown) => Promise<unknown>): PolylaneAPI {
  return { cloudAccountsConnect: connect } as unknown as PolylaneAPI;
}

function multiWorkspaceError() {
  return mapApiError(400, {
    message: 'Bad Request',
    detail: MULTI_WORKSPACE,
    metadata: {
      accounts: [
        { id: 'rw_one', name: 'One' },
        { id: 'rw_two', name: 'Two' },
      ],
      guidance: 'Retry with railwayWorkspaceIds set to the ids of the accounts to connect.',
    },
  });
}

describe('connectRailway', () => {
  it('returns the result for a token that reaches one workspace', async () => {
    const seen: unknown[] = [];
    const result = { provider: 'railway', accounts: [], failures: [] };
    const api = mockApi(async (b) => {
      seen.push(b);
      return result;
    });
    assert.equal(await connectRailway(config, api, body), result);
    assert.deepEqual(seen, [body]);
  });

  it('lists reachable workspaces in the --railway-workspace hint when not interactive', async () => {
    const api = mockApi(async () => {
      throw multiWorkspaceError();
    });
    await assert.rejects(
      () => connectRailway(config, api, body),
      (err: unknown) =>
        err instanceof CLIError &&
        err.exitCode === ExitCode.USAGE &&
        err.message === MULTI_WORKSPACE &&
        (err.hint?.includes('--railway-workspace <id>') ?? false) &&
        (err.hint?.includes('rw_one  One') ?? false) &&
        (err.hint?.includes('rw_two  Two') ?? false)
    );
  });

  it('rethrows a 400 when a workspace selection was already sent', async () => {
    const original = multiWorkspaceError();
    const api = mockApi(async () => {
      throw original;
    });
    await assert.rejects(
      () => connectRailway(config, api, buildRailwayConnectBody('ws_1', 'rw-token', 'rw_one')),
      (err: unknown) => err === original
    );
  });

  it('rethrows a 400 that lists no workspaces', async () => {
    const original = mapApiError(400, { message: 'Bad Request', detail: 'Invalid Railway token' });
    const api = mockApi(async () => {
      throw original;
    });
    await assert.rejects(
      () => connectRailway(config, api, body),
      (err: unknown) => err === original
    );
  });
});
