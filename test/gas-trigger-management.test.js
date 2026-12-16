'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'gas', 'Code.gs'), 'utf8');

function extractFunction(name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} が見つかりません`);
  const end = source.indexOf('\n}', start);
  assert.notEqual(end, -1, `${name} の終端が見つかりません`);
  return source.slice(start, end + 2);
}

function createContext(initialTriggers) {
  const triggers = initialTriggers.slice();
  let projectTriggerReads = 0;
  let created = 0;
  const context = {
    console: { error() {} },
    NOTIFY_TRIGGER_HANDLER: 'checkAndNotifyOverdueOrFailures',
    NOTIFY_TRIGGER_INTERVAL_MINUTES: 15,
    TEACHER_REPORT_TRIGGER_HANDLER: 'sendTeacherReport',
    TEACHER_REPORT_MAX_TIMES: 6,
    _parseHhMm: value => {
      const match = String(value || '').match(/^(\d{1,2}):(\d{2})$/);
      return match ? { hour: Number(match[1]), minute: Number(match[2]) } : null;
    },
    _resolveNotifyRecipients: settings => String(settings.notifyEmailAddress || '').trim(),
    _resolveTeacherReportRecipients: settings => String(settings.teacherReportAddress || '').trim(),
    ScriptApp: {
      getProjectTriggers() {
        projectTriggerReads++;
        return triggers.slice();
      },
      deleteTrigger(trigger) {
        const index = triggers.indexOf(trigger);
        if (index >= 0) triggers.splice(index, 1);
      },
      newTrigger(handler) {
        const trigger = {
          handler,
          getHandlerFunction() { return handler; }
        };
        const builder = {
          timeBased: () => builder,
          everyMinutes: () => builder,
          atHour(hour) { trigger.hour = hour; return builder; },
          nearMinute(minute) { trigger.minute = minute; return builder; },
          everyDays: () => builder,
          create() {
            created++;
            triggers.push(trigger);
            return trigger;
          }
        };
        return builder;
      }
    }
  };
  vm.createContext(context);
  vm.runInContext([
    extractFunction('_syncOverdueEmailTrigger'),
    extractFunction('_syncTeacherReportTriggers'),
    extractFunction('_syncSettingsTriggers'),
    'globalThis.sync = _syncSettingsTriggers;'
  ].join('\n'), context);
  return { context, triggers, getProjectTriggerReads: () => projectTriggerReads, getCreated: () => created };
}

function existingTrigger(handler) {
  return { getHandlerFunction: () => handler };
}

test('設定トリガーを一度の一覧取得で重複なく再作成する', () => {
  const { context, triggers, getProjectTriggerReads } = createContext([
    existingTrigger('checkAndNotifyOverdueOrFailures'),
    existingTrigger('checkAndNotifyOverdueOrFailures'),
    existingTrigger('sendTeacherReport'),
    existingTrigger('sendTeacherReport'),
    existingTrigger('unrelatedHandler')
  ]);

  const ok = context.sync({
    notifyEmailEnabled: true,
    notifyOnOverdue: true,
    notifyEmailAddress: 'teacher@example.com',
    teacherReportEnabled: true,
    teacherReportAddress: 'teacher@example.com',
    teacherReportTimes: ['08:00', '13:30']
  }, '[test]');

  assert.equal(ok, true);
  assert.equal(getProjectTriggerReads(), 1);
  assert.equal(triggers.filter(t => t.getHandlerFunction() === 'checkAndNotifyOverdueOrFailures').length, 1);
  assert.equal(triggers.filter(t => t.getHandlerFunction() === 'sendTeacherReport').length, 2);
  assert.equal(triggers.filter(t => t.getHandlerFunction() === 'unrelatedHandler').length, 1);
});

test('プロジェクトのトリガー上限を超える設定は変更せず失敗扱いにする', () => {
  const unrelated = Array.from({ length: 14 }, (_, i) => existingTrigger(`other${i}`));
  const { context, triggers, getProjectTriggerReads, getCreated } = createContext(unrelated);
  const originalTriggers = triggers.slice();

  const ok = context.sync({
    notifyEmailEnabled: true,
    notifyOnOverdue: true,
    notifyEmailAddress: 'teacher@example.com',
    teacherReportEnabled: true,
    teacherReportAddress: 'teacher@example.com',
    teacherReportTimes: ['07:00', '08:00', '09:00', '10:00', '11:00', '12:00', '13:00']
  }, '[test]');

  assert.equal(ok, false);
  assert.equal(getProjectTriggerReads(), 1);
  assert.equal(getCreated(), 0);
  assert.deepEqual(triggers, originalTriggers);
});
