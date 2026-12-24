import assert from 'node:assert/strict';
import { expect } from 'chai';
import { ArduinoFirmwareUploaderImpl } from '../../node/arduino-firmware-uploader-impl';

interface PendingCommand {
  readonly resolve: (output: string) => void;
  readonly reject: (error: Error) => void;
}

class ControlledFirmwareUploader extends ArduinoFirmwareUploaderImpl {
  readonly calls: string[][] = [];
  readonly pending: PendingCommand[] = [];

  protected override runCommand(args: string[]): Promise<string> {
    this.calls.push(args);
    return new Promise<string>((resolve, reject) =>
      this.pending.push({ resolve, reject })
    );
  }
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('arduino-firmware-uploader-impl', () => {
  describe('list', () => {
    it('should share one in-flight firmware list request for identical fqbn', async () => {
      const uploader = new ControlledFirmwareUploader();

      const first = uploader.list();
      const second = uploader.list();
      expect(second).to.equal(first);

      await flush();
      expect(uploader.calls).to.deep.equal([
        ['firmware', 'list', '--format', 'json'],
      ]);

      uploader.pending[0].resolve(
        JSON.stringify([
          { board_fqbn: 'arduino:avr:uno' },
          { board_fqbn: 'arduino:avr:leonardo' },
        ])
      );
      const [firstResult, secondResult] = await Promise.all([first, second]);
      expect(firstResult).to.deep.equal([
        { board_fqbn: 'arduino:avr:leonardo' },
        { board_fqbn: 'arduino:avr:uno' },
      ]);
      expect(secondResult).to.equal(firstResult);
    });

    it('should serialize firmware list requests for distinct fqbn values', async () => {
      const uploader = new ControlledFirmwareUploader();

      const first = uploader.list('arduino:avr:uno');
      const second = uploader.list('arduino:avr:leonardo');
      expect(second).to.not.equal(first);

      await flush();
      expect(uploader.calls).to.deep.equal([
        ['firmware', 'list', '--fqbn', 'arduino:avr:uno', '--format', 'json'],
      ]);

      uploader.pending[0].resolve('[]');
      await first;

      await flush();
      expect(uploader.calls).to.deep.equal([
        ['firmware', 'list', '--fqbn', 'arduino:avr:uno', '--format', 'json'],
        [
          'firmware',
          'list',
          '--fqbn',
          'arduino:avr:leonardo',
          '--format',
          'json',
        ],
      ]);

      uploader.pending[1].resolve('[]');
      expect(await second).to.deep.equal([]);
    });

    it('should allow retrying and continue queued requests after a failure', async () => {
      const uploader = new ControlledFirmwareUploader();

      const failed = uploader.list('arduino:avr:uno');
      const queued = uploader.list('arduino:avr:leonardo');
      await flush();

      const failure = new Error('Error exited with exit code: 1');
      uploader.pending[0].reject(failure);
      await assert.rejects(failed, (error) => error === failure);

      await flush();
      expect(uploader.calls.length).to.equal(2);
      uploader.pending[1].resolve('[]');
      expect(await queued).to.deep.equal([]);

      const retried = uploader.list('arduino:avr:uno');
      await flush();
      expect(uploader.calls.length).to.equal(3);
      uploader.pending[2].resolve('[]');
      expect(await retried).to.deep.equal([]);
    });
  });
});
