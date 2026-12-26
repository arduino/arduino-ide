import fs from 'node:fs';
import { join } from 'node:path';
import {
  injectable,
  inject,
  postConstruct,
} from '@theia/core/shared/inversify';
import { EnvVariablesServer } from '@theia/core/lib/common/env-variables';
import { FileUri } from '@theia/core/lib/common/file-uri';
import { promisify } from 'util';
import { MonitorSettingsProvider } from './monitor-settings-provider';
import { Deferred } from '@theia/core/lib/common/promise-util';
import {
  longestPrefixMatch,
  reconcileSettings,
} from './monitor-settings-utils';
import { ILogger } from '@theia/core';
import { PluggableMonitorSettings } from '../../common/protocol';

const MONITOR_SETTINGS_FILE = 'pluggable-monitor-settings.json';

@injectable()
export class MonitorSettingsProviderImpl implements MonitorSettingsProvider {
  @inject(EnvVariablesServer)
  protected readonly envVariablesServer: EnvVariablesServer;

  @inject(ILogger)
  protected logger: ILogger;

  // deferred used to guarantee file operations are performed after the service is initialized
  protected ready = new Deferred<void>();

  // The running monitor needs all settings, but only the baud rate is user-selectable.
  private readonly currentSettings: Record<string, PluggableMonitorSettings> =
    {};
  private savedSettings: Record<string, PluggableMonitorSettings>;

  // this is the path to the pluggable monitor settings file, set during init
  private pluggableMonitorSettingsPath: string;

  @postConstruct()
  protected init(): void {
    (async () => {
      // get the monitor settings file path
      const configDirUri = await this.envVariablesServer.getConfigDirUri();
      this.pluggableMonitorSettingsPath = join(
        FileUri.fsPath(configDirUri),
        MONITOR_SETTINGS_FILE
      );

      // read existing settings
      await this.readSettingsFromFS();

      // init is done, resolve the deferred and unblock any call that was waiting for it
      this.ready.resolve();
    })();
  }

  async getSettings(
    monitorId: string,
    defaultSettings: PluggableMonitorSettings
  ): Promise<PluggableMonitorSettings> {
    // wait for the service to complete the init
    await this.ready.promise;

    const { matchingSettings } = this.longestPrefixMatch(monitorId);
    const { baudrate } = matchingSettings;

    this.currentSettings[monitorId] = this.reconcileSettings(
      baudrate ? { baudrate } : {},
      defaultSettings
    );
    return this.currentSettings[monitorId];
  }

  async setSettings(
    monitorId: string,
    settings: PluggableMonitorSettings
  ): Promise<PluggableMonitorSettings> {
    // wait for the service to complete the init
    await this.ready.promise;

    const newSettings = this.reconcileSettings(
      settings,
      this.currentSettings[monitorId] || {}
    );
    this.currentSettings[monitorId] = newSettings;
    const { baudrate } = newSettings;
    this.savedSettings[monitorId] = baudrate ? { baudrate } : {};

    await this.writeSettingsToFS();
    return newSettings;
  }

  private reconcileSettings(
    newSettings: PluggableMonitorSettings,
    defaultSettings: PluggableMonitorSettings
  ): PluggableMonitorSettings {
    // MonitorService compares settings by index, but the CLI can return them in any order.
    const settings = reconcileSettings(newSettings, defaultSettings);
    const ordered: PluggableMonitorSettings = {};
    for (const id of Object.keys(settings).sort()) {
      ordered[id] = settings[id];
    }
    return ordered;
  }

  private async readSettingsFromFS(): Promise<void> {
    const rawJson = await promisify(fs.readFile)(
      this.pluggableMonitorSettingsPath,
      {
        encoding: 'utf8',
        flag: 'a+', // a+ = append and read, creating the file if it doesn't exist
      }
    );

    if (!rawJson) {
      this.savedSettings = {};
    }

    try {
      this.savedSettings = JSON.parse(rawJson);
    } catch (error) {
      this.logger.error(
        'Could not parse the pluggable monitor settings file. Using empty file.'
      );
      this.savedSettings = {};
    }
  }

  private async writeSettingsToFS(): Promise<void> {
    await promisify(fs.writeFile)(
      this.pluggableMonitorSettingsPath,
      JSON.stringify(this.savedSettings)
    );
  }

  private longestPrefixMatch(id: string): {
    matchingPrefix: string;
    matchingSettings: PluggableMonitorSettings;
  } {
    return longestPrefixMatch(id, this.savedSettings);
  }
}
