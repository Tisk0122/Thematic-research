'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ADMIN = fs.readFileSync(path.join(__dirname, '..', 'js', 'admin.js'), 'utf8');
const CSP_BINDINGS = fs.readFileSync(path.join(__dirname, '..', 'js', 'csp-bindings.js'), 'utf8');
const REMOTE_ADMIN = fs.readFileSync(path.join(__dirname, '..', 'js', 'admin-remote-settings.js'), 'utf8');
const HTML = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8');
const KIOSK_HTML = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const USB_SETTINGS_HTML = fs.readFileSync(path.join(__dirname, '..', 'usb', 'remote-settings.html'), 'utf8');
const COMPONENTS_CSS = fs.readFileSync(path.join(__dirname, '..', 'css', 'admin-components.css'), 'utf8');
const ANALYTICS_CSS = fs.readFileSync(path.join(__dirname, '..', 'css', 'admin-analytics.css'), 'utf8');
const ALL_ADMIN_CSS = COMPONENTS_CSS + '\n' + ANALYTICS_CSS;
const REMOTE_CSS = fs.readFileSync(path.join(__dirname, '..', 'css', 'admin-remote-settings.css'), 'utf8');
const SERVER = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

test('概要: 取得失敗を空データや正常状態として表示しない', () => {
  assert.ok(ADMIN.includes('Promise.allSettled(['), '概要データは個別の取得結果を扱う');
  assert.ok(ADMIN.includes("loansResult.status === 'fulfilled'"), '貸出情報の取得状態を判定する');
  assert.ok(ADMIN.includes("failuresResult.status === 'fulfilled'"), '故障情報の取得状態を判定する');
  assert.ok(ADMIN.includes("devicesResult.status === 'fulfilled'"), '端末情報の取得状態を判定する');
  assert.ok(ADMIN.includes('概要データを取得できません'), '取得失敗を画面に明示する');
  assert.ok(ADMIN.includes('端末別の状態は表示していません'), '不完全なデータで端末を貸出可能に見せない');
  assert.ok(HTML.includes('id="stat-total-devices">--</span>'), '初期表示で端末数を0と誤認させない');
});

test('概要: 正常な0台と端末情報の取得失敗を区別する', () => {
  assert.ok(ADMIN.includes("登録された端末はありません"), '正常な0台は登録端末がないと表示する');
  assert.ok(ADMIN.includes("一部のデータを取得できないため、端末別の状態を表示できません。"),
    '取得失敗時は端末状態を非表示にする');
});

test('故障端末: 端末一覧の取得失敗を空リストとして黙って処理しない', () => {
  const start = ADMIN.indexOf('async function loadFailures() {');
  const end = ADMIN.indexOf('\nfunction _setNavBadge', start);
  assert.ok(start !== -1 && end > start, '故障端末一覧の読み込み処理を確認できる');
  const loadFailures = ADMIN.slice(start, end);
  assert.match(loadFailures, /apiJson\('\/api\/devices'\)\.catch\(error => \{\s*showToast\('端末一覧の取得に失敗しました: ' \+ error\.message, 'error'\);/);
});

test('概要: 次に選定される貸出端末を現在の選定ルールで表示する', () => {
  assert.ok(HTML.includes('id="stat-next-device"') && HTML.includes('id="stat-next-device-note"'),
    '次の貸出候補と状況説明を表示する');
  assert.ok(ADMIN.includes("gasAction('getAvailableDevice')") &&
    ADMIN.includes('renderNextDeviceCandidate(nextDeviceResult)'),
    '概要の更新ごとにローカルの貸出候補を取得する');
  assert.ok(ADMIN.includes('現時点の候補です。貸出状況で変わります') &&
    ADMIN.includes('貸出可能な端末はありません') &&
    ADMIN.includes('候補を取得できません'),
    '候補なしと取得失敗を区別し、変動する候補であることを説明する');
});

test('分析内訳カードは内容以上に縦へ引き伸ばさない', () => {
  assert.ok(/\.analytics-breakdown-card\s*\{[^}]*align-self:\s*start;[^}]*grid-template-rows:\s*auto;/s.test(ALL_ADMIN_CSS),
    '分析内訳カードを内容高に合わせ、1frによる余白の引き伸ばしを防ぐ');
});

test('ヘルス警告: Arduino切断をトップバーと概要で伝え、取得失敗を明示する', () => {
  assert.ok(!HTML.includes('global-arduino-alert'), '画面最上部に重なる固定警告を使わない');
  assert.ok(!ADMIN.includes('updateGlobalArduinoAlert'), '重複する固定警告の更新処理を持たない');
  assert.ok(ADMIN.includes("warnings.some(w => w.code === 'arduino_disconnected')"),
    'トップバーにArduino切断を個別に表示する');
  assert.ok(ADMIN.includes('const visibleWarnings = warnings;'),
    'Arduino警告を概要のヘルス警告一覧に表示する');
  assert.ok(COMPONENTS_CSS.includes('flex-wrap: wrap;') &&
    COMPONENTS_CSS.includes('body.has-arduino-alert .shell') === false,
    'トップバーを折り返し可能にし、固定警告用のシェル余白を使わない');
  assert.ok(ADMIN.includes('updateHealthTilesUnavailable()'), '状態取得失敗時は正常・切断と断定しない');
  assert.ok(ADMIN.includes('システム状態を確認できません'), 'ヘルス取得失敗を画面に明示する');
  assert.ok(ADMIN.includes('if (healthy === false)') && ADMIN.includes('周辺機器の確認が必要です'),
    '警告がない場合でもシステム状態の異常を正常と表示しない');
});

test('ヘルス警告: 解錠失敗後は扉の開放確認まで管理画面を正常扱いしない', () => {
  assert.ok(ADMIN.includes("w.code === 'door_unlock_failed'"),
    '扉の解錠・開放確認失敗をヘルス警告として扱う');
  assert.ok(ADMIN.includes("door_unlock_failed: 'arduino'"),
    '警告から扉・鍵の状態画面へ移動できる');
  assert.ok(ADMIN.includes("? '要確認' : '接続済み'") &&
    ADMIN.includes('扉の開放を確認できていません'),
    'Arduinoが接続中でも扉の開放に失敗した場合は正常表示しない');
  assert.ok(ADMIN.includes("data.type === 'door_health_status'"),
    '扉の開放失敗・復旧を管理画面へ即時反映する');
  assert.ok(SERVER.includes('_doorHealth.expectOpen(deviceId)') &&
    SERVER.includes('_doorHealth.recordFailure(deviceId') &&
    SERVER.includes('_doorHealth.getIssues().forEach'),
    '解錠応答と扉センサーの結果をヘルス状態へ反映する');
});

test('ヘルス警告: GASからHTTP 503が続く場合にトークン再ペアリングを誤案内しない', () => {
  assert.ok(SERVER.includes('/HTTP 503/i.test(syncError)'),
    'HTTP 503を設定不備や同期トークン不一致と区別する');
  assert.ok(SERVER.includes('GASの実行履歴と通信状態を確認してください'),
    'HTTP 503の実情に合う確認先を案内する');
});

test('貸出一覧: 経過時間の表示名を実際の値に合わせ、操作ボタンを押しやすくする', () => {
  assert.ok(ADMIN.includes('_elapsedTimeLabel(l.checkoutTime)'), '貸出からの経過時間を表示する');
  assert.ok(HTML.includes('<th>貸出からの経過時間</th>'), '経過時間の列名を実態に合わせる');
  const loansViewStart = HTML.indexOf('id="view-loans"');
  const activeTableStart = HTML.indexOf('<table class="table table--fixed">', loansViewStart);
  const colgroupStart = HTML.indexOf('<colgroup>', activeTableStart);
  const colgroupEnd = HTML.indexOf('</colgroup>', colgroupStart);
  const activeColumnWidths = [...HTML.slice(colgroupStart, colgroupEnd).matchAll(/<col class="col-w-(\d+)">/g)]
    .map(([, width]) => Number(width));
  assert.deepEqual(activeColumnWidths, [8, 17, 18, 18, 14, 14, 11],
    '貸出中一覧の全列幅を用途に応じて配分し、未使用の右余白を作らない');
  assert.equal(activeColumnWidths.reduce((total, width) => total + width, 0), 100,
    '列幅がテーブル全体を過不足なく使う');
  const activeRowsStart = ADMIN.indexOf('body.innerHTML = list.map(l => `', ADMIN.indexOf('function applyActiveFilter()'));
  const activeRowsEnd = ADMIN.indexOf("`).join('');", activeRowsStart);
  const activeRowsTemplate = ADMIN.slice(activeRowsStart, activeRowsEnd);
  assert.equal((activeRowsTemplate.match(/<td(?:\s|>)/g) || []).length, 7,
    '貸出一覧の行は7つの見出しに対応するセルを持つ');
  assert.ok(activeRowsTemplate.includes('student-cell-name student-cell-name--loan') &&
    activeRowsTemplate.includes('student-cell-name-text'),
  '貸出中の氏名と状態バッジを別要素として配置する');
  assert.ok(COMPONENTS_CSS.includes('.student-cell-name--loan .chip {\n  margin-left: 8px;') &&
    COMPONENTS_CSS.includes('vertical-align: middle;'),
  '貸出中の氏名と状態バッジの間隔・縦位置を揃える');
  assert.ok(activeRowsTemplate.includes(`<td class="text-sub">\${escHtml(l.email || 'メール未登録')}</td>`),
    'メールアドレスを見出しと同じ列に表示する');
  assert.ok(HTML.includes('<span class="nav-label">ブラックリスト</span>'), 'BL略語を利用者向け表示にしない');
  assert.ok(ADMIN.includes('<div class="table-actions">'), '一覧の編集・削除ボタンを横並びにする');
  assert.ok(ADMIN.includes('aria-label="履歴を編集"'), 'アイコン操作に具体的な読み上げ名を付ける');
  assert.ok(COMPONENTS_CSS.includes('.table-actions .icon-btn {\n  width: 40px;\n  height: 40px;'),
    '表内のアイコン操作領域を40pxにする');
  assert.ok(COMPONENTS_CSS.includes('.btn-sm { min-height: 40px; height: 40px;'),
    '小ボタンの高さを操作しやすい40pxにする');
});

test('管理一覧は列幅を割合で配分し、未指定列に余白が偏らない', () => {
  for (const bodyId of [
    'history-table-body',
    'fail-table-body',
    'bl-table-body',
    'users-table-body',
    'email-verification-table-body'
  ]) {
    const bodyIndex = HTML.indexOf(`id="${bodyId}"`);
    assert.notEqual(bodyIndex, -1, `${bodyId} の一覧が存在する`);
    const tableStart = HTML.lastIndexOf('<table', bodyIndex);
    const tableEnd = HTML.indexOf('</table>', bodyIndex);
    assert.ok(tableStart !== -1 && tableEnd > bodyIndex, `${bodyId} のテーブルを特定できる`);
    const tableHtml = HTML.slice(tableStart, tableEnd + '</table>'.length);
    const colgroup = tableHtml.match(/<colgroup>([\s\S]*?)<\/colgroup>/);
    assert.ok(colgroup, `${bodyId} に列幅の定義がある`);

    const widths = [...colgroup[1].matchAll(/<col\b[^>]*class="col-w-([\d.]+)"/g)]
      .map(([, width]) => Number(width));
    const headerCount = [...tableHtml.matchAll(/<th(?:\s|>)/g)].length;
    assert.equal(widths.length, headerCount, `${bodyId} の全列に幅を指定する`);
    assert.ok(Math.abs(widths.reduce((total, width) => total + width, 0) - 100) < 0.001,
      `${bodyId} の列幅でテーブル全体を使い切る`);
  }
});

test('管理画面の状態・検索アイコン: 意味に合うSVGと押しやすい検索ボタンを使う', () => {
  const searchClearButtons = [...HTML.matchAll(/<button\b[^>]*class="search-clear-btn"[\s\S]*?<\/button>/g)];
  assert.equal(searchClearButtons.length, 6, '6か所の検索クリア操作を確認する');
  assert.ok(searchClearButtons.every(([button]) =>
    button.includes('class="lucide lucide-x"') && button.includes('aria-hidden="true"')),
  '検索クリアにLucideのxアイコンを使う');
  assert.ok(ADMIN.includes('_INTEGRITY_ICONS = {') && ADMIN.includes('ok: \'<svg aria-hidden="true"'),
    '整合性チェックの状態アイコンをSVGで定義する');
  assert.ok(ADMIN.includes('<svg aria-hidden="true" width="14" height="14"') &&
    ADMIN.includes('直近の送信エラー（${count(status.lastError.attempts)}回失敗'),
    '送信エラーの警告アイコンを既存の強調色に合わせたSVGにする');
  assert.ok(COMPONENTS_CSS.includes('.settings-search .input { width: 100%; padding-left: 32px; padding-right: 40px; }') &&
    COMPONENTS_CSS.includes('.settings-search-clear {\n  position: absolute;') &&
    COMPONENTS_CSS.includes('width: 32px;') && COMPONENTS_CSS.includes('height: 32px;'),
    'クリアアイコンの大きさを保ちながら操作領域を32pxにする');
  assert.ok(HTML.includes('data-view="audit"') && HTML.includes('<span class="nav-label">操作ログ</span>') &&
    HTML.includes('<rect x="5" y="4" width="14" height="18" rx="2" />'),
    '操作ログに記録を表すクリップボードアイコンを使う');
  assert.ok(HTML.includes('data-view="remote"') && HTML.includes('<span class="nav-label">リモート設定</span>') &&
    HTML.includes('<line x1="4" y1="6" x2="20" y2="6" />'),
    'リモート設定に調整を表すスライダーアイコンを使う');
  assert.ok(HTML.includes('id="tile-arduino-icon"') &&
    HTML.includes('<path d="M9 7V3M15 7V3" />') &&
    HTML.includes('<span class="tile-label">施錠システム</span>'),
    '施錠システムの接続状態にプラグアイコンを使う');
});

test('削除操作はすべて共有のごみ箱SVGを使用する', () => {
  assert.ok(HTML.includes('<symbol id="admin-icon-trash" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'),
    'ごみ箱アイコンは共通の寸法・線幅・端点でSVGシンボルとして一度だけ定義する');
  assert.ok(ADMIN.includes('const ADMIN_TRASH_ICON = \'<svg class="admin-action-icon lucide lucide-trash-2"'),
    '動的な削除操作は共有アイコンマークアップを使う');
  for (const [action, cspAction] of [
    ['deleteHistoryEntry', 'delete-history'],
    ['deleteUserRecordById', 'delete-user'],
    ['deleteRecording', 'delete-recording'],
    ['removeEmailPattern', 'remove-email-pattern'],
    ['removeTeacherReportTime', 'remove-teacher-report-time'],
    ['deleteBackup', 'delete-backup']
  ]) {
    const index = ADMIN.indexOf(`data-csp-action="${cspAction}"`);
    assert.notEqual(index, -1, `${action} の操作ボタンが存在する`);
    const button = ADMIN.slice(index, ADMIN.indexOf('</button>', index));
    assert.ok(button.includes('ADMIN_TRASH_ICON'), `${action} は共通ごみ箱アイコンを使う`);
    assert.ok(CSP_BINDINGS.includes(`'${cspAction}':`), `${action} はCSP対応の操作に接続する`);
  }
  const staticButtons = [...HTML.matchAll(/<button\b[\s\S]*?<\/button>/g)].map(([button]) => button);
  for (const [action, id] of [
    ['confirmClearData', 'static-65'],
    ['showMaintenanceDialog', 'static-72'],
    ['submitMaintenance', 'static-159']
  ]) {
    const button = staticButtons.find(item => item.includes(`data-csp-click-id="${id}"`));
    assert.ok(button, `${action} のボタンが存在する`);
    assert.ok(CSP_BINDINGS.includes(`id: "${id}", event: "click", handler: function(event) { ${action}`),
      `${action} はCSP対応のクリック操作に接続する`);
    assert.ok(button.includes('class="admin-action-icon lucide lucide-trash-2"') &&
      button.includes('href="#admin-icon-trash"'),
      `${action} は共通ごみ箱アイコンを使う`);
  }
  assert.ok(!ADMIN.includes('<polyline points="3 6 5 6 21 6"/>'),
    '削除ごとに異なるごみ箱SVGを埋め込まない');
});

test('キオスクと管理者の機能アイコンは操作内容に合うLucideアイコンを使う', () => {
  const backButtons = [...KIOSK_HTML.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)]
    .map(([button]) => button)
    .filter(button => button.includes('class="lucide lucide-arrow-left"'));
  assert.equal(backButtons.length, 2, 'キオスクの戻る操作2か所に矢印アイコンを使う');
  assert.equal((KIOSK_HTML.match(/class="lucide lucide-door-open"/g) || []).length, 2,
    '貸出・返却の扉開放警告にdoor-openを使う');
  assert.equal((KIOSK_HTML.match(/class="lucide lucide-triangle-alert"/g) || []).length, 2,
    '貸出・返却の手動確認警告にtriangle-alertを使う');
  assert.ok(ADMIN.includes('class="lucide lucide-triangle-alert"') &&
    ADMIN.includes('class="lucide lucide-arrow-right"'),
  '管理者の入力エラーとヘルス警告アクションにLucideアイコンを使う');
  assert.ok(USB_SETTINGS_HTML.includes('id="lock-btn"') &&
    USB_SETTINGS_HTML.includes('class="lucide lucide-unplug"'),
  'リモート設定の切断操作にunplugを使う');
  assert.ok(!ADMIN.includes('>⚠') && !ADMIN.includes('>→') && !HTML.includes('>✕') &&
    !KIOSK_HTML.includes('>←'),
  '置き換え対象の機能アイコンにテキスト記号を残さない');
});

test('使用統計グラフはホバーなしで件数を表示し、タップで詳細を確認できる', () => {
  assert.ok(ADMIN.includes("function renderBarChart(barsId, labelsId, detailId, data)"),
    '棒グラフの件数と詳細表示を共通で描画する');
  assert.ok(ADMIN.includes('<span class="bar-chart-value">${value}</span>'),
    '各棒に件数を常時表示する');
  assert.ok(ADMIN.includes('aria-label="${escHtml(label)}の貸出件数: ${value}件"'),
    '各棒に時間帯または日付と件数の読み上げ名を設定する');
  assert.ok(ADMIN.includes("function selectStatsBar(bar, detailId)") &&
    ADMIN.includes("document.getElementById(detailId).textContent = bar.getAttribute('aria-label')"),
    'タップした棒の詳細を表示する');
  assert.ok(HTML.includes('id="stats-hourly-detail" aria-live="polite"') &&
    HTML.includes('id="stats-daily-detail" aria-live="polite"'),
    '時間別と日別の選択結果をライブリージョンに表示する');
  assert.ok(ALL_ADMIN_CSS.includes('.bar-chart-value {') &&
    ALL_ADMIN_CSS.includes('.bar-chart-col.is-selected .bar-chart-fill {') &&
    ALL_ADMIN_CSS.includes('.bar-chart-col {\n  flex: 1;\n  height: 100%;'),
    '件数ラベル、押せる棒全体の操作領域、選択状態を示す');
});

test('可変量の一覧をカード内スクロールに隠さず本文内で確認できる', () => {
  for (const selector of [
    '.card-head .card-title,',
    '.tile-value {',
    '.door-tile-sub {',
    '.table-wrap {',
    '#overview-device-grid {',
    '#email-patterns-list,',
    '#teacher-report-times-list {',
    '#rs-pending-list {',
    '#rs-lock-list,',
    '#rs-auto-list {',
    '#audit-list {',
    '#integrity-result {'
  ]) {
    assert.ok(COMPONENTS_CSS.includes(selector), `${selector} の可変コンテンツを制御する`);
  }
  assert.ok(/\.table-wrap\s*\{[^}]*height:\s*auto;[^}]*max-height:\s*none;[^}]*overflow-x:\s*auto;[^}]*overflow-y:\s*hidden;/s.test(COMPONENTS_CSS),
    'テーブルを内容に合わせて伸ばし、狭い画面では横方向だけ操作可能にする');
  assert.ok(HTML.includes('id="storage-progress-card"\n                aria-hidden="true"\n                style="visibility:hidden;') &&
    COMPONENTS_CSS.includes('#storage-progress-card[aria-hidden="true"]') &&
    COMPONENTS_CSS.includes('display: none;'),
    '初期状態の進捗欄は表示・読み上げ対象に含めない');
  assert.ok(ADMIN.includes("card.style.visibility = fresh ? 'visible' : 'hidden'") &&
    ADMIN.includes("card.setAttribute('aria-hidden', fresh ? 'false' : 'true')"),
    '非表示の進捗情報を読み上げ対象から外し、表示時に戻す');
  assert.ok(COMPONENTS_CSS.includes('height: 64px;') &&
    ADMIN.includes("el.style.visibility = 'hidden'") &&
    ADMIN.includes("el.setAttribute('aria-hidden', 'false')") &&
    HTML.includes('id="history-pager" style="visibility:hidden" aria-hidden="true"'),
    'ページ送りは結果件数にかかわらず領域を確保し、不要時は読み上げ対象から外す');
  assert.ok(/\.rs-request-card\s*\{[^}]*height:\s*auto;[^}]*overflow:\s*visible;/s.test(REMOTE_CSS) &&
    /\.rs-request-body\s*\{[^}]*overflow:\s*visible;/s.test(REMOTE_CSS),
    '遠隔依頼カードを項目数や文章量に合わせて伸ばす');
});

test('リモート設定と運用設定の状態カードは、説明と操作を分けて折返しを防ぐ', () => {
  assert.ok(REMOTE_CSS.includes('grid-template-columns: 10px minmax(0, 1fr) auto;'),
    '状態説明に広い可変幅を確保し、操作ボタンを独立させる');
  assert.ok(REMOTE_CSS.includes('white-space: nowrap;') &&
    REMOTE_CSS.includes('flex: 0 0 auto;'),
    '状態カードの操作ボタンラベルを折り返さない');
  assert.ok(REMOTE_CSS.includes('min-height: 72px;') &&
    REMOTE_CSS.includes('overflow: visible;'),
    '状態説明の固定高とカード内スクロールを使わない');
  assert.ok(HTML.includes('class="banner cloud-sync-banner" id="cloud-sync-banner"') &&
    HTML.includes('class="banner rs-status-banner"'),
    '運用設定とリモート設定で状態カードの統一レイアウトを使う');
  assert.ok(REMOTE_ADMIN.includes('最終確認 ${fmtDateTime(d.poll.lastOkAt)} · 約') &&
    ADMIN.includes('この端末に保存済み · ${fmtDateTime(res.updatedAt)} ·'),
    '状態説明は必要な日時と保存情報を保ったまま簡潔に表示する');
});

test('全扉の状態カードは一覧をカード内スクロールに隠さず表示する', () => {
  assert.ok(COMPONENTS_CSS.includes('#admin-door-grid {\n  height: auto;\n  overflow: visible;\n  grid-template-columns: repeat(6, minmax(0, 1fr));\n  gap: 12px;\n}'),
    '扉一覧を6列にし、高さを内容に合わせてカード内スクロールをなくす');
  assert.ok(COMPONENTS_CSS.includes('#overview-device-grid {\n  height: auto;\n  max-height: none;\n  overflow: visible;\n  grid-template-columns: repeat(6, minmax(0, 1fr));\n  gap: 12px;\n}'),
    '概要画面の端末一覧を6列で本文の自然な高さに表示する');
  assert.ok(HTML.includes('<div class="card door-status-card">'),
    '扉状況カードに限定したヘッダーの折返しを適用する');
  assert.ok(HTML.includes('id="door-connection-notice" role="status" aria-live="polite" hidden'),
    '未接続時に状態と操作不可の理由を通知する');
  assert.match(HTML, /id="btn-open-all-doors"[\s\S]*?disabled title="施錠装置に接続し、扉情報を取得すると利用できます"/,
    '接続確認までは一括解錠を無効にする');
  assert.ok(ADMIN.includes('if (!_doorActionsAvailable) {'),
    '解錠関数でも接続状態を検査し、無効化を迂回した操作を防ぐ');
  assert.ok(ADMIN.includes('const actionsAvailable = res.connected === true && entries.length > 0;') &&
    ADMIN.includes("if (actionsAvailable && state === 'open')"),
    '未接続時は保持された古い状態を表示せず、扉操作も出さない');
  assert.ok(!COMPONENTS_CSS.includes('.door-tile--unknown { opacity: 0.55; }'),
    '状態不明のタイル全体を薄くして可読性を落とさない');
  assert.ok(COMPONENTS_CSS.includes('#admin-door-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }') &&
    COMPONENTS_CSS.includes('#admin-door-grid { grid-template-columns: repeat(3, minmax(0, 1fr)); }') &&
    COMPONENTS_CSS.includes('#admin-door-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }'),
    '画面幅に合わせてカード列数を減らす');
});

test('貸出概況の4カードは広い画面を均等に使い、狭い画面では2列にする', () => {
  assert.ok(ALL_ADMIN_CSS.includes('.stats-overview-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 14px; }'),
    '4枚のカードが統計セクションの幅を均等に使う');
  assert.ok(ALL_ADMIN_CSS.includes('grid-template-areas:\n    "label value"\n    "note value";'),
    '広いカード内ではラベルと補足を左、数値を右に配置する');
  assert.ok(ALL_ADMIN_CSS.includes('@media (max-width: 1000px) {\n  .stats-overview-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }\n}'),
    '幅が狭い画面では2列に折り返す');
  assert.ok(ALL_ADMIN_CSS.includes('.stats-overview-grid .tile { display: flex; align-items: flex-start; }'),
    '小さい画面では内容を縦に戻して読みやすさを保つ');
});

test('端末状況は複数行にし、絞り込みの詳細条件を必要時だけ表示する', () => {
  assert.ok(COMPONENTS_CSS.includes('#overview-device-grid {\n  height: auto;\n  max-height: none;\n  overflow: visible;\n  grid-template-columns: repeat(6, minmax(0, 1fr));\n  gap: 12px;\n}'),
    '端末カードを6列にして一列への詰め込みを避ける');
  for (const [toggleId, panelId] of [
    ['active-filter-toggle', 'active-filter-panel'],
    ['history-filter-toggle', 'history-filter-panel'],
    ['rec-filter-toggle', 'rec-filter-panel']
  ]) {
    assert.ok(HTML.includes(`id="${toggleId}"`) && HTML.includes(`aria-controls="${panelId}"`),
      `${toggleId} から詳細条件を開閉できる`);
    assert.ok(HTML.includes(`class="filter-advanced-panel" id="${panelId}" hidden`),
      `${panelId} を初期状態では閉じておく`);
  }
  assert.ok(COMPONENTS_CSS.includes('.filter-advanced-panel {\n  grid-column: 1 / -1;'),
    '詳細条件を通常フローで表示し、下の一覧を覆わない');
  assert.ok(HTML.includes('filter-toolbar-clear" id="active-filter-clear"') &&
    HTML.includes('filter-toolbar-clear" id="history-filter-clear"') &&
    HTML.includes('filter-toolbar-clear" id="rec-filter-clear"'),
    '一覧ごとに条件クリア操作をまとめる');
  assert.ok(ADMIN.includes('function _syncFilterToolbarUi('),
    '保存済み条件とクリアボタンの表示を同期する');
});

test('故障端末・ブラックリスト一覧は一括選択なしで個別操作できる', () => {
  for (const viewId of ['view-failures', 'view-blacklist']) {
    const start = HTML.indexOf(`id="${viewId}"`);
    const end = HTML.indexOf('</section>', start);
    assert.notEqual(start, -1, `${viewId} が存在する`);
    assert.doesNotMatch(HTML.slice(start, end), /type="checkbox"/, `${viewId} に選択チェックボックスを表示しない`);
  }
  assert.doesNotMatch(HTML, /fail-batch-bar|bl-batch-bar|fail-select-all|bl-select-all/,
    '一括操作バーと全選択を表示しない');
  assert.doesNotMatch(ADMIN, /toggleFailureSelect|toggleAllFailures|batchResolveFailures|toggleBlSelect|toggleAllBlacklist|batchRemoveBlacklist/,
    '故障端末・ブラックリストの一括選択処理を持たない');
  assert.doesNotMatch(CSP_BINDINGS, /toggle-failure-select|toggle-blacklist-select|batchResolveFailures|batchRemoveBlacklist/,
    '削除した一括操作をイベントに配線しない');
  assert.ok(ADMIN.includes('data-csp-action="resolve-failure"') &&
    ADMIN.includes('data-csp-action="remove-blacklist"'),
  '故障の修理完了とブラックリスト解除は1件ずつ実行できる');
});

test('録画の名称を実態に合わせ、管理機能を分類する', () => {
  assert.ok(HTML.includes('<span class="nav-label">貸出・返却録画</span>'), '録画メニューで用途を明示する');
  assert.ok(HTML.includes('貸出・返却手続き中に記録された映像を確認・管理します'),
    '録画ビューの説明を記録範囲に合わせる');
  assert.ok(!HTML.includes('本人確認映像'), '貸出・返却録画を本人確認映像と限定しない');
  assert.ok(HTML.includes('class="sidebar-section-label">利用者管理</div>'), '利用者向け機能を分類する');
  assert.ok(HTML.includes('class="sidebar-section-label">統計・操作履歴</div>'), '統計・操作履歴を分類する');
  assert.ok(HTML.includes('class="sidebar-section-label">設定・保守</div>'), '技術ログを設定・保守に分類する');
});
