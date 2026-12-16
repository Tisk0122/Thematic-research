'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '..', 'gas', 'Code.gs'), 'utf8');

function extractFunction(name) {
  const match = new RegExp('^function\\s+' + name + '\\s*\\(', 'm').exec(source);
  assert.ok(match, `${name} が gas/Code.gs に見つかりません`);
  const rest = source.slice(match.index);
  const end = rest.search(/^\}/m);
  assert.notEqual(end, -1, `${name} の終端が見つかりません`);
  return rest.slice(0, end + 2);
}

function createContext(overrides = {}) {
  const sentTriggers = [];
  const deletedTriggers = [];
  const triggers = [];
  const context = {
    NOTIFY_TRIGGER_HANDLER: 'checkAndNotifyOverdueOrFailures',
    NOTIFY_TRIGGER_INTERVAL_MINUTES: 15,
    TEACHER_REPORT_TRIGGER_HANDLER: 'sendTeacherReport',
    TEACHER_REPORT_MAX_TIMES: 6,
    Session: {
      getEffectiveUser() {
        throw new Error('GAS実行アカウントを宛先として参照してはいけません');
      }
    },
    ScriptApp: {
      getProjectTriggers: () => triggers,
      deleteTrigger(trigger) {
        deletedTriggers.push(trigger);
        const index = triggers.indexOf(trigger);
        if (index >= 0) triggers.splice(index, 1);
      },
      newTrigger(handler) {
        const trigger = { handler, schedule: [] };
        const builder = {
          timeBased() { return builder; },
          everyMinutes(minutes) { trigger.schedule.push(['everyMinutes', minutes]); return builder; },
          atHour(hour) { trigger.schedule.push(['atHour', hour]); return builder; },
          nearMinute(minute) { trigger.schedule.push(['nearMinute', minute]); return builder; },
          everyDays(days) { trigger.schedule.push(['everyDays', days]); return builder; },
          create() { sentTriggers.push(trigger); triggers.push(trigger); return trigger; }
        };
        return builder;
      }
    },
    ...overrides
  };
  vm.createContext(context);
  [
    '_resolveNotifyRecipients',
    '_resolveTeacherReportRecipients',
    '_syncOverdueEmailTrigger',
    '_parseHhMm',
    '_syncTeacherReportTriggers',
    '_syncSettingsTriggers',
    '_syncTriggersIfSettingsChanged',
    'sendTeacherReport'
  ].forEach(name => vm.runInContext(extractFunction(name), context));
  context.__sentTriggers = sentTriggers;
  context.__deletedTriggers = deletedTriggers;
  context.__triggers = triggers;
  return context;
}

test('送信先未設定時はGAS実行アカウントへフォールバックしない', () => {
  const gas = createContext();
  assert.equal(gas._resolveNotifyRecipients({ notifyEmailAddress: '' }), '');
  assert.equal(gas._resolveNotifyRecipients({}), '');
  assert.equal(gas._resolveNotifyRecipients({ notifyEmailAddress: '  ' }), '');
  assert.equal(gas._resolveNotifyRecipients({ notifyEmailAddress: 'ops@example.jp' }), 'ops@example.jp');
  assert.equal(gas._resolveTeacherReportRecipients({ teacherReportAddress: '' }), '');
  assert.equal(gas._resolveTeacherReportRecipients({}), '');
  assert.equal(gas._resolveTeacherReportRecipients({ teacherReportAddress: '  ' }), '');
  assert.equal(gas._resolveTeacherReportRecipients({ teacherReportAddress: 'teacher@example.jp' }), 'teacher@example.jp');
});

test('定期レポートは宛先が設定されている場合だけメール送信する', () => {
  let settings = { teacherReportEnabled: true, teacherReportAddress: '' };
  let gathered = 0;
  const sent = [];
  const gas = createContext({
    DEFAULT_SETTINGS: {},
    getRemoteSettings: () => ({ settings }),
    _gatherStatusReportPayload: () => { gathered++; return {}; },
    _sendStatusReportEmail: (...args) => { sent.push(args); }
  });

  gas.sendTeacherReport();
  assert.equal(gathered, 0);
  assert.equal(sent.length, 0);

  settings = { teacherReportEnabled: true, teacherReportAddress: 'reports@example.jp' };
  gas.sendTeacherReport();
  assert.equal(gathered, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], 'reports@example.jp');
});

test('宛先未設定なら通知トリガーを削除し、新しいトリガーを作らない', () => {
  const gas = createContext();
  gas.__triggers.push(
    { getHandlerFunction: () => 'sendTeacherReport' },
    { getHandlerFunction: () => 'checkAndNotifyOverdueOrFailures' }
  );

  gas._syncTeacherReportTriggers({
    teacherReportEnabled: true,
    teacherReportAddress: '',
    teacherReportTimes: ['07:30', '17:00']
  });
  gas._syncOverdueEmailTrigger({
    notifyEmailEnabled: true,
    notifyOnOverdue: true,
    notifyEmailAddress: ''
  });

  assert.equal(gas.__deletedTriggers.length, 2);
  assert.equal(gas.__sentTriggers.length, 0);
  assert.equal(gas.__triggers.length, 0);
});

test('宛先を削除・追加したときにGASの既存トリガー設定を再同期する', () => {
  const properties = new Map();
  const synced = [];
  const gas = createContext({
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: key => properties.get(key) || null,
        setProperty: (key, value) => properties.set(key, value)
      })
    }
  });
  gas._syncOverdueEmailTrigger = settings => synced.push(['alert', settings.notifyEmailAddress || '']);
  gas._syncTeacherReportTriggers = settings => synced.push(['report', settings.teacherReportAddress || '']);
  const settings = {
    notifyEmailEnabled: true,
    notifyOnOverdue: true,
    notifyEmailAddress: 'alerts@example.jp',
    teacherReportEnabled: true,
    teacherReportAddress: 'reports@example.jp',
    teacherReportTimes: ['07:30', '17:00']
  };

  gas._syncTriggersIfSettingsChanged(settings);
  gas._syncTriggersIfSettingsChanged(settings);
  assert.equal(synced.length, 2);

  gas._syncTriggersIfSettingsChanged({ ...settings, teacherReportAddress: '' });
  assert.equal(synced.length, 4);
  assert.deepEqual(synced.slice(2), [['alert', 'alerts@example.jp'], ['report', '']]);
});
