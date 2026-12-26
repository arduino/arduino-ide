import { expect } from 'chai';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import temp from 'temp';
import { MonitorSettingsProviderImpl } from '../../node/monitor-settings/monitor-settings-provider-impl';
import { createBaseContainer } from './node-test-bindings';

describe('MonitorSettingsProviderImpl', () => {
  const monitorId = 'arduino:avr:uno-COM1-serial';
  const tracked = temp.track();
  let configDirPath: string;
  let settingsPath: string;

  beforeEach(() => {
    configDirPath = tracked.mkdirSync();
    settingsPath = path.join(configDirPath, 'pluggable-monitor-settings.json');
  });

  afterEach(() => tracked.cleanupSync());

  async function createProvider() {
    const container = await createBaseContainer({ configDirPath });
    return container.resolve(MonitorSettingsProviderImpl);
  }

  function setting(id: string, selectedValue: string, values = ['on', 'off']) {
    return { id, label: id, type: 'enum', values, selectedValue };
  }

  it('should use board defaults for port settings saved by older IDEs', async () => {
    const baudrate = setting('baudrate', '115200', ['9600', '115200']);
    const saved = {
      baudrate,
      dtr: setting('dtr', 'on'),
      rts: setting('rts', 'on'),
    };
    await fs.writeFile(settingsPath, JSON.stringify({ [monitorId]: saved }));
    const provider = await createProvider();

    const settings = await provider.getSettings(monitorId, {
      baudrate: setting('baudrate', '9600', baudrate.values),
      dtr: setting('dtr', 'off'),
      rts: setting('rts', 'off'),
    });
    expect(settings).to.deep.equal({
      baudrate,
      dtr: setting('dtr', 'off'),
      rts: setting('rts', 'off'),
    });
  });

  it('should restore only the baud rate from a saved board prefix', async () => {
    const baudrate = setting('baudrate', '115200', ['9600', '115200']);
    const saved = {
      baudrate,
      dtr: setting('dtr', 'on'),
      rts: setting('rts', 'on'),
    };
    await fs.writeFile(
      settingsPath,
      JSON.stringify({ 'arduino:avr:uno': saved })
    );
    const provider = await createProvider();

    const settings = await provider.getSettings(monitorId, {
      baudrate: setting('baudrate', '9600', baudrate.values),
      dtr: setting('dtr', 'off'),
      rts: setting('rts', 'off'),
    });
    expect(settings).to.deep.equal({
      baudrate,
      dtr: setting('dtr', 'off'),
      rts: setting('rts', 'off'),
    });
  });

  it('should save only the baud rate and keep the full running configuration', async () => {
    await fs.writeFile(settingsPath, '{}');
    const provider = await createProvider();
    const baudrate = setting('baudrate', '115200', ['9600', '115200']);
    const custom = setting('custom', 'on');
    const initial = await provider.getSettings(monitorId, {
      custom,
      baudrate: setting('baudrate', '9600', baudrate.values),
    });
    const order = Object.keys(initial);

    const settings = await provider.setSettings(monitorId, { baudrate });
    expect(Object.keys(settings)).to.deep.equal(order);
    expect(settings).to.deep.equal({ baudrate, custom });
    expect(JSON.parse(await fs.readFile(settingsPath, 'utf8'))).to.deep.equal({
      [monitorId]: { baudrate },
    });

    const reopened = await provider.getSettings(monitorId, {
      baudrate: setting('baudrate', '9600', baudrate.values),
      custom: setting('custom', 'off'),
    });
    expect(Object.keys(reopened)).to.deep.equal(order);
    expect(reopened).to.deep.equal({
      baudrate,
      custom: setting('custom', 'off'),
    });

    const unchanged = await provider.setSettings(monitorId, {});
    expect(Object.keys(unchanged)).to.deep.equal(order);
  });
});
