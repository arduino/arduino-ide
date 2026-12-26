import fs from 'node:fs';
import path from 'node:path';
import temp from 'temp';
import { expect } from 'chai';
import childProcess, { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mock } from 'node:test';
import {
  CancellationToken,
  CancellationTokenSource,
  isCancelled,
} from '@theia/core/lib/common/cancellation';
import { safeLoad, safeDump } from 'js-yaml';
import { ArduinoDaemonImpl, DaemonError } from '../../node/arduino-daemon-impl';
import { spawnCommand } from '../../node/exec-util';
import { CLI_CONFIG } from '../../node/cli-config';

const track = temp.track();

class SilentArduinoDaemonImpl extends ArduinoDaemonImpl {
  constructor(private logFormat: 'text' | 'json') {
    super();
  }

  override onData(data: string): void {
    // NOOP
  }

  override async spawnDaemonProcess(token?: CancellationToken): Promise<{
    daemon: ChildProcess;
    port: number;
  }> {
    return super.spawnDaemonProcess(token);
  }

  protected override async getSpawnArgs(): Promise<string[]> {
    const cliConfigPath = await this.initCliConfig();
    return [
      'daemon',
      '--format',
      'jsonmini',
      '--port',
      '0',
      '--config-file',
      cliConfigPath,
      '-v',
      '--log-format',
      this.logFormat,
    ];
  }

  private async initCliConfig(): Promise<string> {
    const cliPath = this.getExecPath();
    const destDir = track.mkdirSync();
    await spawnCommand(cliPath, ['config', 'init', '--dest-dir', destDir]);
    const content = fs.readFileSync(path.join(destDir, CLI_CONFIG), {
      encoding: 'utf8',
    });
    const cliConfig = safeLoad(content);
    const modifiedContent = safeDump(cliConfig);
    fs.writeFileSync(path.join(destDir, CLI_CONFIG), modifiedContent, {
      encoding: 'utf8',
    });
    return path.join(destDir, CLI_CONFIG);
  }
}

describe('arduino-daemon-impl', () => {
  after(() => {
    track.cleanupSync();
  });

  describe('startup', () => {
    const daemon = Object.assign(new SilentArduinoDaemonImpl('json'), {
      getSpawnArgs: async () => [],
    });

    afterEach(() => mock.restoreAll());

    function fakeChild() {
      return Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        exitCode: null,
        signalCode: null,
        kill: mock.fn(),
      });
    }

    function simulateSpawn(
      write: (child: ReturnType<typeof fakeChild>) => void
    ) {
      const child = fakeChild();
      mock.method(childProcess, 'spawn', () => {
        queueMicrotask(() => write(child));
        return child;
      });
      return child;
    }

    it('waits for the port after a warning on stderr', async () => {
      const child = simulateSpawn(({ stderr, stdout }) => {
        stderr.emit('data', 'Warning: Documents directory not found');
        stdout.emit('data', '{"IP":"127.0.0.1","Port":"1234"}\n');
      });
      const { port } = await daemon.spawnDaemonProcess();
      expect(port).to.equal(1234);
      expect(child.kill.mock.callCount()).to.equal(0);
    });

    it('rejects and terminates a daemon that never reports readiness', async () => {
      const service = Object.assign(new SilentArduinoDaemonImpl('json'), {
        getSpawnArgs: async () => [],
        startupTimeoutMs: 25,
      });
      const child = simulateSpawn(() => {
        // No startup output or exit event.
      });
      const cancellation = new CancellationTokenSource();
      const fallback = setTimeout(() => cancellation.cancel(), 250);
      try {
        const error = await service
          .spawnDaemonProcess(cancellation.token)
          .catch((err) => err);
        expect(error).to.be.an('error');
        expect(isCancelled(error)).to.be.false;
        expect(error.message).to.include('timed out');
        expect(child.kill.mock.callCount()).to.equal(1);
      } finally {
        clearTimeout(fallback);
        cancellation.dispose();
      }
    });

    it('does not terminate a daemon after successful readiness', async () => {
      const service = Object.assign(new SilentArduinoDaemonImpl('json'), {
        getSpawnArgs: async () => [],
        startupTimeoutMs: 25,
      });
      const child = simulateSpawn(({ stdout }) =>
        stdout.emit('data', '{"IP":"127.0.0.1","Port":"1234"}\n')
      );
      const { port } = await service.spawnDaemonProcess();
      expect(port).to.equal(1234);
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(child.kill.mock.callCount()).to.equal(0);
    });

    it('rejects if the daemon exits before reporting a port', async () => {
      simulateSpawn((child) => child.emit('exit', 1, null));
      const error = await daemon.spawnDaemonProcess().catch((err) => err);
      expect(error).to.be.an('error');
      expect(error.message).to.include('exit code: 1');
    });

    it('terminates a failed daemon and preserves the startup error', async () => {
      const child = simulateSpawn(({ stderr }) =>
        stderr.emit('data', 'Failed to listen: address already in use')
      );
      const error = await daemon.spawnDaemonProcess().catch((err) => err);
      expect(error).to.be.instanceOf(DaemonError);
      expect(error.code).to.equal(DaemonError.ADDRESS_IN_USE);
      expect(child.kill.mock.callCount()).to.equal(1);
    });

    function startupService() {
      const service = new SilentArduinoDaemonImpl('json');
      Object.assign(service, {
        logger: { error: mock.fn() },
        notificationService: { notifyDaemonDidStart: mock.fn() },
      });
      return service;
    }

    it('retries after a silent daemon times out', async () => {
      const service = Object.assign(startupService(), {
        getSpawnArgs: async () => [],
        startupTimeoutMs: 25,
      });
      const silent = fakeChild();
      const responding = fakeChild();
      let attempts = 0;
      mock.method(childProcess, 'spawn', () => {
        if (++attempts === 1) {
          return silent;
        }
        queueMicrotask(() =>
          responding.stdout.emit('data', '{"IP":"127.0.0.1","Port":"1234"}\n')
        );
        return responding;
      });
      const fallback = setTimeout(() => service.stop(), 3_000);
      try {
        expect(await service.start()).to.equal(1234);
        expect(attempts).to.equal(2);
        expect(silent.kill.mock.callCount()).to.equal(1);
        expect(responding.kill.mock.callCount()).to.equal(0);
      } finally {
        clearTimeout(fallback);
      }
    });

    for (const action of ['stop', 'restart'] as const) {
      it(`does not retry an earlier start after ${action}`, async () => {
        const service = startupService();
        let attempts = 0;
        mock.method(service, 'spawnDaemonProcess', async () => {
          if (++attempts === 1) {
            throw new Error('Failed to start');
          }
          return { daemon: new ChildProcess(), port: 4000 + attempts };
        });
        const first = service.start().catch((err) => err);
        await new Promise((resolve) => setImmediate(resolve));
        await service[action]();
        expect(isCancelled(await first)).to.be.true;
        expect(attempts).to.equal(action === 'stop' ? 1 : 2);
        expect(await service.tryGetPort()).to.equal(
          action === 'stop' ? undefined : 4002
        );
      });
    }

    it('terminates a daemon still waiting for its port on stop', async () => {
      const child = simulateSpawn(() => daemon.stop());
      const error = await daemon.start().catch((err) => err);
      expect(isCancelled(error)).to.be.true;
      expect(child.kill.mock.callCount()).to.equal(1);
    });

    it('terminates a daemon that becomes ready after stop', async () => {
      const service = startupService();
      const child = new ChildProcess();
      const kill = mock.method(child, 'kill', () => true);
      mock.method(service, 'spawnDaemonProcess', async () => ({
        daemon: child,
        port: 1234,
      }));
      const first = service.start().catch((err) => err);
      await service.stop();
      expect(isCancelled(await first)).to.be.true;
      expect(kill.mock.callCount()).to.equal(1);
      expect(await service.tryGetPort()).to.be.undefined;
    });

    it('stops after five failed startup attempts', async () => {
      const service = startupService();
      const failure = new Error('Could not start daemon');
      let attempts = 0;
      mock.method(service, 'spawnDaemonProcess', async () => {
        if (++attempts <= 5) {
          throw failure;
        }
        // Let an unbounded retry finish without starting a real process.
        return { daemon: new ChildProcess(), port: 1234 };
      });
      const error = await service.start().catch((err) => err);
      expect(attempts).to.equal(5);
      expect(error).to.equal(failure);
    });
  });

  it('should parse the port address when the log format is json', async () => {
    const { daemon, port } = await new SilentArduinoDaemonImpl(
      'json'
    ).spawnDaemonProcess();

    expect(port).not.to.be.undefined;
    expect(port).not.to.be.equal('0');
    daemon.kill();
  });

  it('should parse the port address when the log format is text', async () => {
    const { daemon, port } = await new SilentArduinoDaemonImpl(
      'text'
    ).spawnDaemonProcess();

    expect(port).not.to.be.undefined;
    expect(port).not.to.be.equal('0');
    daemon.kill();
  });
});
