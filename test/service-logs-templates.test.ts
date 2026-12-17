import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { serviceLogsCommand } from '../src/commands/service/logs';
import { CLIError } from '../src/errors/base';
import { ExitCode } from '../src/errors/codes';
import type { Config } from '../src/config/schema';

describe('service logs --templates', () => {
  it('fails with a usage hint instead of calling the API', async () => {
    await assert.rejects(
      () => serviceLogsCommand.execute({} as Config, {} as never, { templates: true, _: ['payments'] }),
      (err: unknown) =>
        err instanceof CLIError &&
        err.exitCode === ExitCode.USAGE &&
        (err.hint?.includes('polylane service logs') ?? false)
    );
  });
});
