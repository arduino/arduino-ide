import { enableJSDOM } from '@theia/core/lib/browser/test/jsdom';
const disableJSDOM = enableJSDOM();

import { FrontendApplicationConfigProvider } from '@theia/core/lib/browser/frontend-application-config-provider';
FrontendApplicationConfigProvider.set({});

import { DisposableCollection } from '@theia/core/lib/common/disposable';

import { CommandEvent, CommandRegistry } from '@theia/core/lib/common/command';
import { Emitter } from '@theia/core/lib/common/event';
import { deepClone } from '@theia/core/lib/common/objects';
import { wait } from '@theia/core/lib/common/promise-util';
import { Mutable } from '@theia/core/lib/common/types';
import URI from '@theia/core/lib/common/uri';
import {
  Container,
  ContainerModule,
  injectable,
} from '@theia/core/shared/inversify';
import { expect } from 'chai';
import { doesNotReject, rejects } from 'node:assert/strict';
import {
  BoardsDataStore,
  BoardsDataStoreChangeEvent,
} from '../../browser/boards/boards-data-store';
import { BoardsServiceProvider } from '../../browser/boards/boards-service-provider';
import {
  Debug,
  debuggingNotSupported,
  isDebugEnabled,
  noPlatformInstalledFor,
} from '../../browser/contributions/debug';
import { NotificationCenter } from '../../browser/notification-center';
import { noBoardSelected } from '../../common/nls';
import {
  BoardsConfigChangeEvent,
  BoardsPackage,
  CompileSummary,
  ExecutableService,
  type BoardDetails,
  type DetectedPorts,
  type PortIdentifier,
  type Programmer,
} from '../../common/protocol';
import {
  BoardsConfig,
  emptyBoardsConfig,
} from '../../common/protocol/boards-service';
import { createPort, detectedPort } from '../common/fixtures';
import { bindSketchesContribution } from './browser-test-bindings';
import { aBoard, aPackage } from './fixtures/boards';

disableJSDOM();

describe('debug', () => {
  describe('startDebug', () => {
    const port = createPort('COM4');
    const otherPort = createPort('COM5');

    function setup(
      selectedPort: PortIdentifier | undefined,
      detectedPorts: DetectedPorts
    ) {
      const debug = new MockDebug();
      const provider = {
        boardsConfig: { selectedBoard: aBoard, selectedPort },
        detectedPorts,
      };
      const sketch = { uri: 'file:///sketch' };
      const ports: (PortIdentifier | undefined)[] = [];
      Object.assign(debug, {
        boardsServiceProvider: provider,
        sketchServiceClient: {
          tryGetCurrentSketch: () => sketch,
          currentSketch: async () => sketch,
        },
        executableService: { list: async () => ({ cliUri: 'file:///cli' }) },
        boardsDataStore: { getData: async () => BoardsDataStore.Data.EMPTY },
        sketchesService: { getIdeTempFolderUri: async () => 'file:///tmp' },
        fileService: { fsPath: async (uri: URI) => uri.path.toString() },
        hostedPluginSupport: { didStart: Promise.resolve() },
        commandService: {
          executeCommand(id: string, params: { port?: PortIdentifier }) {
            expect(id).to.equal('arduino.debug.start');
            ports.push(params.port);
            return true;
          },
        },
      });
      return { debug, provider, ports };
    }

    it('should use the detected port selected when each debug session starts', async () => {
      const { debug, provider, ports } = setup(port, {
        ...detectedPort(otherPort),
        ...detectedPort(port),
      });
      const firstSession = debug['startDebug']();
      provider.boardsConfig.selectedPort = otherPort;
      await firstSession;
      await debug['startDebug']();

      expect(ports).to.deep.equal([
        { address: 'COM4', protocol: 'serial' },
        { address: 'COM5', protocol: 'serial' },
      ]);
    });

    it('should start without a port when none is selected', async () => {
      const { debug, ports } = setup(undefined, detectedPort(otherPort));
      await debug['startDebug']();
      expect(ports).to.deep.equal([undefined]);
    });

    it('should ignore a stale selection even if the address matches another protocol', async () => {
      const { debug, ports } = setup(port, {
        ...detectedPort(createPort(port.address, 'network')),
        ...detectedPort(otherPort),
      });
      await debug['startDebug']();
      expect(ports).to.deep.equal([undefined]);
    });

    it('should omit a port disconnected during startup without substituting another port', async () => {
      const { debug, provider, ports } = setup(port, detectedPort(port));
      const session = debug['startDebug']();
      provider.detectedPorts = detectedPort(otherPort);
      provider.boardsConfig.selectedPort = otherPort;
      await session;
      expect(ports).to.deep.equal([undefined]);
    });
  });

  describe('isDebugEnabled', () => {
    const fqbn = 'a:b:c';
    const name = 'ABC';
    const board = { fqbn, name };
    const p1: Programmer = { id: 'p1', name: 'P1', platform: 'The platform' };
    const p2: Programmer = { id: 'p2', name: 'P2', platform: 'The platform' };
    const data: BoardsDataStore.Data = {
      configOptions: [],
      defaultProgrammerId: 'p1',
      programmers: [p1, p2],
      selectedProgrammer: p1,
    };
    const boardDetails: BoardDetails = {
      buildProperties: [],
      configOptions: [],
      defaultProgrammerId: 'p1',
      programmers: [p1, p2],
      fqbn,
      PID: '0',
      VID: '0',
      requiredTools: [],
    };

    it('should error when no board selected', async () => {
      await rejects(
        isDebugEnabled(
          undefined,
          unexpectedCall(),
          unexpectedCall(),
          unexpectedCall(),
          unexpectedCall()
        ),
        (reason) =>
          reason instanceof Error && reason.message === noBoardSelected
      );
    });

    it('should error when platform is not installed (FQBN is undefined)', async () => {
      await rejects(
        isDebugEnabled(
          { name, fqbn: undefined },
          unexpectedCall(),
          unexpectedCall(),
          unexpectedCall(),
          unexpectedCall()
        ),
        (reason) =>
          reason instanceof Error &&
          reason.message === noPlatformInstalledFor(board.name)
      );
    });

    it('should error when platform is not installed (board details not available)', async () => {
      await rejects(
        isDebugEnabled(
          board,
          () => undefined,
          () => data,
          (fqbn) => fqbn,
          unexpectedCall()
        ),
        (reason) =>
          reason instanceof Error &&
          reason.message === noPlatformInstalledFor(board.name)
      );
    });

    it('should resolve when no programmer is selected (arduino/arduino-cli#2540)', async () => {
      const copyData: Mutable<BoardsDataStore.Data> = deepClone(data);
      delete copyData.selectedProgrammer;
      await doesNotReject(
        isDebugEnabled(
          board,
          () => boardDetails,
          () => copyData,
          (fqbn) => fqbn,
          async (params) => {
            expect(params.programmer).to.be.undefined;
            return params.fqbn;
          }
        )
      );
    });

    it('should error when it fails to get the debug info from the CLI', async () => {
      await rejects(
        isDebugEnabled(
          board,
          () => boardDetails,
          () => data,
          (fqbn) => fqbn,
          () => {
            throw new Error('unhandled error');
          }
        ),
        (reason) =>
          reason instanceof Error &&
          reason.message === debuggingNotSupported(board.name)
      );
    });

    it('should resolve when debugging is supported', async () => {
      await doesNotReject(
        isDebugEnabled(
          board,
          () => boardDetails,
          () => data,
          (fqbn) => fqbn,
          () => Promise.resolve(`${fqbn}:USBMode=hwcdc`)
        )
      );
    });

    describe('onDidChangeMessage', () => {
      let debug: MockDebug;
      let onDidChangeMessageEvents: (string | undefined)[];

      let toDisposeAfterEach: DisposableCollection;
      let mockBoardsConfig: BoardsConfig;
      let mockBoardsConfigDidChangeEmitter: Emitter<BoardsConfigChangeEvent>;
      let mockPlatformDidInstallEmitter: Emitter<{ item: BoardsPackage }>;
      let mockPlatformDidUninstallEmitter: Emitter<{ item: BoardsPackage }>;
      let mockBoardsDataStoreDidChangeEmitter: Emitter<BoardsDataStoreChangeEvent>;
      let mockDidExecuteCommandEmitter: Emitter<CommandEvent>;

      beforeEach(() => {
        mockBoardsConfig = emptyBoardsConfig();
        mockBoardsConfigDidChangeEmitter = new Emitter();
        mockPlatformDidInstallEmitter = new Emitter();
        mockPlatformDidUninstallEmitter = new Emitter();
        mockBoardsDataStoreDidChangeEmitter = new Emitter();
        mockDidExecuteCommandEmitter = new Emitter();
        toDisposeAfterEach = new DisposableCollection(
          mockBoardsConfigDidChangeEmitter,
          mockPlatformDidInstallEmitter,
          mockPlatformDidUninstallEmitter,
          mockBoardsDataStoreDidChangeEmitter,
          mockDidExecuteCommandEmitter
        );

        const container = createContainer();
        const d = container.get<Debug>(Debug);
        expect(d).to.be.an.instanceOf(MockDebug);
        debug = d as MockDebug;

        onDidChangeMessageEvents = [];
        toDisposeAfterEach.push(
          debug['onDidChangeMessage']((event) => {
            onDidChangeMessageEvents.push(event);
          })
        );

        const commandRegistry: Mutable<CommandRegistry> =
          container.get<CommandRegistry>(CommandRegistry);
        commandRegistry['onDidExecuteCommand'] =
          mockDidExecuteCommandEmitter.event;
        debug.onStart();
      });

      it('should update on board identifier change', async () => {
        mockBoardsConfigDidChangeEmitter.fire({
          previousSelectedBoard: undefined,
          selectedBoard: { fqbn: 'a:b:c', name: 'ABC' },
        });
        await wait(1);

        expect(onDidChangeMessageEvents).deep.equal([undefined]);
      });

      it('should not update on port identifier change', async () => {
        mockBoardsConfigDidChangeEmitter.fire({
          previousSelectedPort: undefined,
          selectedPort: { protocol: 'serial', address: 'COM1' },
        });
        await wait(1);

        expect(onDidChangeMessageEvents).to.be.empty;
      });

      it('should update on platform install', async () => {
        mockPlatformDidInstallEmitter.fire({
          item: aPackage,
        });
        await wait(1);

        expect(onDidChangeMessageEvents).deep.equal([undefined]);
      });

      it('should update on platform uninstall', async () => {
        mockPlatformDidUninstallEmitter.fire({
          item: aPackage,
        });
        await wait(1);

        expect(onDidChangeMessageEvents).deep.equal([undefined]);
      });

      it('should update on boards data store change when affects the selected board', async () => {
        mockBoardsConfig = {
          selectedBoard: { fqbn: 'a:b:c', name: '' },
          selectedPort: undefined,
        };
        mockBoardsDataStoreDidChangeEmitter.fire({
          changes: [
            {
              fqbn: 'a:b:c',
              data: BoardsDataStore.Data.EMPTY, // it does not matter
            },
          ],
        });
        await wait(1);

        expect(onDidChangeMessageEvents).deep.equal([undefined]);
      });

      it('should not update on boards data store change when does not affect the selected board', async () => {
        mockBoardsConfig = {
          selectedBoard: { fqbn: 'a:b:c', name: '' },
          selectedPort: undefined,
        };
        mockBoardsDataStoreDidChangeEmitter.fire({
          changes: [
            {
              fqbn: 'x:y:z',
              data: BoardsDataStore.Data.EMPTY, // it does not matter
            },
          ],
        });
        await wait(1);

        expect(onDidChangeMessageEvents).to.be.empty;
      });

      it('should update after verify', async () => {
        const summary: CompileSummary = {
          buildPath: '',
          buildProperties: [],
          executableSectionsSize: [],
          usedLibraries: [],
          boardPlatform: undefined,
          buildPlatform: undefined,
          buildOutputUri: '',
        };
        mockDidExecuteCommandEmitter.fire({
          commandId: 'arduino.languageserver.notifyBuildDidComplete',
          args: [summary],
        });
        await wait(1);

        expect(onDidChangeMessageEvents).deep.equal([undefined]);
      });

      it('should not update when unrelated command executes', async () => {
        mockDidExecuteCommandEmitter.fire({
          commandId: 'other.command',
          args: [],
        });
        await wait(1);

        expect(onDidChangeMessageEvents).to.be.empty;
      });

      it('should update the error message', async () => {
        debug.isDebugEnabledMock = Promise.reject(new Error('my error'));
        mockBoardsConfigDidChangeEmitter.fire({
          previousSelectedBoard: undefined,
          selectedBoard: { fqbn: 'a:b:c', name: 'ABC' },
        });
        await wait(1);

        expect(onDidChangeMessageEvents).deep.equal(['my error']);
      });

      afterEach(() => toDisposeAfterEach.dispose());

      function createContainer(): Container {
        const container = new Container({ defaultScope: 'Singleton' });
        container.load(
          new ContainerModule((bind, unbind, isBound, rebind) => {
            bind(MockDebug).toSelf().inSingletonScope();
            bind(Debug).toService(MockDebug);
            bindSketchesContribution(bind, unbind, isBound, rebind);
            bind(ExecutableService).toConstantValue(<ExecutableService>{});
            rebind(NotificationCenter).toConstantValue(<NotificationCenter>{
              get onPlatformDidInstall() {
                return mockPlatformDidInstallEmitter.event;
              },
              get onPlatformDidUninstall() {
                return mockPlatformDidUninstallEmitter.event;
              },
            });
            rebind(BoardsServiceProvider).toConstantValue(<
              BoardsServiceProvider
            >{
              get onBoardsConfigDidChange() {
                return mockBoardsConfigDidChangeEmitter.event;
              },
              get boardsConfig() {
                return mockBoardsConfig;
              },
            });
            rebind(BoardsDataStore).toConstantValue(<BoardsDataStore>{
              get onDidChange() {
                return mockBoardsDataStoreDidChangeEmitter.event;
              },
            });
          })
        );
        return container;
      }
    });

    function unexpectedCall(): () => never {
      return () => expect.fail('unexpected call');
    }
  });
});

@injectable()
class MockDebug extends Debug {
  isDebugEnabledMock: Promise<string> = Promise.resolve('a:b:c:USBMode:hwcdc');

  constructor() {
    super();
    this['isDebugEnabled'] = () => this.isDebugEnabledMock;
  }
}
