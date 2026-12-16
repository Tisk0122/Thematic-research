'use strict';

/**
 * キオスク画面の自動全画面化
 * - 起動時に全画面化を試みる
 * - 全画面でない状態でのタップ/クリックをきっかけに全画面化する
 *   （ブラウザのユーザー操作要件を満たすため）
 * - 生徒画面（index.html）・管理者画面（admin.html）・貸出状況ボード
 *   （board.html）ともにこの端末専用の単一キオスク運用のため、常時・例外なく
 *   全画面を維持する。管理者画面からボードへ戻る場合も同様。
 * - ブラウザのウィンドウ自体がすでに画面全体を占めている場合（--kiosk や
 *   ウィンドウマネージャによる全画面）は Fullscreen API を使わない。
 *   API で重ねて全画面化すると、ページ遷移のたびに API 側の全画面だけが
 *   解除されて一瞬だけ通常表示に戻るため、ウィンドウ全画面に任せる。
 * - 唯一の例外は、OS標準の画面キーボードでの自由入力に依存する項目
 *   （text/email/number等のinput、textarea、contenteditable要素）。
 *   フォーカス中に全画面状態の変化（リサイズ扱い）が起きると画面キーボードが
 *   閉じてしまう環境があり、それを避けるためだけに全画面化を一時的にスキップする。
 *   管理者画面には検索欄・編集フォームなど多数の入力欄があるため、
 *   個別のID指定ではなく要素の種類で汎用的に判定する。
 *   ボタン・カスタムキーパッド・ドラムロール選択などは対象外（＝全画面を妨げない）。
 * - 管理者の退避手段: 本運用は Chromium の --kiosk 起動のため、ページ側の
 *   Fullscreen API からウィンドウを解除することは原理的にできない。
 *   そのため実際の「全画面を終了」は管理者セッション認証済みのサーバー API
 *   （POST /api/kiosk/exit → exit-kiosk.sh）でキオスク用ブラウザを閉じて行う
 *   （admin.html のトップバー／ログイン画面から操作する）。閉じた画面の再表示は
 *   start.sh や再ログインで行う。
 * - Escキーなどで全画面が解除された場合も、次の操作で自動的に復帰する。
 * - タブ/ウィンドウ切り替えから戻った際（visibilitychange/focus）も復帰する。
 * - ページ遷移（生徒画面⇔管理者画面など）の直後は、ブラウザのユーザー操作要件に
 *   より自動再全画面化が失敗することがあるが、その場合も最初のタップ/クリックで
 *   即座に復帰する。
 * - F11・F12・DevTools系ショートカットなど、ページ側でpreventDefault可能な
 *   キー操作はここでブロックする（Ctrl+W/Alt+Tab等、OS/ブラウザが直接処理する
 *   ものはJSでは防げないため、別レイヤー(Chromeポリシー・WM設定・X11設定)で対処）。
 */
(function () {
  function getFullscreenElement() {
    return document.fullscreenElement ||
      document.webkitFullscreenElement ||
      document.mozFullScreenElement ||
      document.msFullscreenElement ||
      null;
  }

  function isFullscreen() {
    return !!getFullscreenElement();
  }

  // OS標準の画面キーボードでの自由入力に依存する要素かどうかを汎用的に判定する。
  // ID列挙ではなく要素の種類で判定することで、生徒画面の「お名前」欄だけでなく、
  // 管理者画面の検索欄・編集フォームなど多数の入力欄にも自動的に対応できる。
  const TEXT_INPUT_TYPES = new Set([
    'text', 'search', 'email', 'tel', 'url', 'number', 'password', 'date',
    'datetime-local', 'month', 'time', 'week'
  ]);

  function needsNativeKeyboard(el) {
    if (!el || !el.tagName) return false;
    const tag = el.tagName.toUpperCase();
    if (tag === 'TEXTAREA') return true;
    if (tag === 'INPUT') {
      const type = (el.getAttribute('type') || 'text').toLowerCase();
      return TEXT_INPUT_TYPES.has(type) && !el.disabled && !el.readOnly;
    }
    if (el.isContentEditable) return true;
    return false;
  }

  function requestFullscreen(el) {
    el = el || document.documentElement;
    try {
      if (el.requestFullscreen) {
        const pr = el.requestFullscreen();
        if (pr && typeof pr.catch === 'function') {
          pr.catch(() => {});
        }
        return pr;
      } else if (el.webkitRequestFullscreen) {
        el.webkitRequestFullscreen();
      } else if (el.mozRequestFullScreen) {
        el.mozRequestFullScreen();
      } else if (el.msRequestFullscreen) {
        el.msRequestFullscreen();
      }
    } catch (_) {
      // 全画面化に失敗しても致命的ではないため握りつぶす
    }
  }

  // evt を伴う場合はイベント発生元が、伴わない場合は現在フォーカス中の要素が
  // OS標準の画面キーボードに依存する入力欄なら、キーボード表示を妨げないよう
  // 全画面化を一時的にスキップする。
  //
  const pageAttr = document.body && document.body.getAttribute('data-page');
  const IS_KIOSK = pageAttr === 'kiosk';

  // ウィンドウ自体がすでにディスプレイ全体を占めているか。
  // キオスク運用（--kiosk・WMの全画面）では true になり、Fullscreen API を
  // 重ねる必要がない。ここで API を使わないことが、管理画面⇔ボード間の
  // 遷移で「一瞬だけ全画面が解除される」現象の根本対策になる。
  function isWindowFullscreen() {
    if (!window.screen) return false;
    // タスクバー等を除いた利用可能領域と比較する。ウィンドウマネージャの
    // 全画面はこの領域（または画面全体）を占めるため、どちらか一方を
    // 満たしていればウィンドウ全画面とみなす。
    const sw = Number(window.screen.availWidth || window.screen.width) || 0;
    const sh = Number(window.screen.availHeight || window.screen.height) || 0;
    if (sw <= 0 || sh <= 0) return false;
    return window.innerWidth >= sw - 2 && window.innerHeight >= sh - 2;
  }

  function tryEnterFullscreen(evt) {
    // 生徒画面はChromium --kiosk / ウィンドウマネージャの全画面で表示する。
    // Fullscreen APIを重ねると、タッチ操作時にブラウザ独自の「全画面を終了」
    // オーバーレイが現れるため、生徒画面ではAPIによる全画面化を使わない。
    if (IS_KIOSK) return;
    if (isFullscreen()) return;
    // ウィンドウがすでに全画面なら、ページ遷移で解除される API 全画面は使わない。
    if (isWindowFullscreen()) return;
    // 「全画面終了」ボタンでキオスクブラウザを閉じる処理中だけは再入しない。
    if (window.__kioskAllowFullscreenExit === true) return;
    if (evt && needsNativeKeyboard(evt.target)) return;
    if (needsNativeKeyboard(document.activeElement)) return;
    requestFullscreen();
  }

  let fullscreenRecoveryTimer = null;
  let fullscreenRecoveryAttempts = 0;
  function scheduleFullscreenRecovery() {
    if (fullscreenRecoveryTimer !== null || fullscreenRecoveryAttempts >= 8) return;
    fullscreenRecoveryTimer = setTimeout(() => {
      fullscreenRecoveryTimer = null;
      fullscreenRecoveryAttempts++;
      tryEnterFullscreen();
      if (isFullscreen()) {
        fullscreenRecoveryAttempts = 0;
      } else {
        scheduleFullscreenRecovery();
      }
    }, 250);
  }

  // 起動直後・ページ遷移直後に試みる（DOMContentLoadedの方がloadより早く、
  // 直前の操作（例: 管理者画面への遷移リンクのクリック）の余韻が残っている
  // 状態に近いタイミングで試せるため、両方で試行する）。
  document.addEventListener('DOMContentLoaded', () => tryEnterFullscreen());
  window.addEventListener('load', () => {
    tryEnterFullscreen();
    // ボード画面は起動後にウィンドウマネージャが全画面化する。その完了後に
    // 判定し直すことで、ウィンドウ全画面の上に API 全画面を重ねない。
    setTimeout(() => tryEnterFullscreen(), 600);
    setTimeout(() => tryEnterFullscreen(), 2000);
  });
  // bfcache（戻る/進むキャッシュ）からの復元時にも試みる
  window.addEventListener('pageshow', () => tryEnterFullscreen());

  // 全画面が解除されたことを検知したら、常に再全画面化する。
  // 明示的な「全画面終了」処理中（__kioskAllowFullscreenExit）だけは除外する。
  ['fullscreenchange', 'webkitfullscreenchange', 'mozfullscreenchange', 'MSFullscreenChange']
    .forEach(evt => document.addEventListener(evt, () => {
      if (isFullscreen()) {
        fullscreenRecoveryAttempts = 0;
        return;
      }
      if (IS_KIOSK) return;
      if (window.__kioskAllowFullscreenExit === true) return;
      scheduleFullscreenRecovery();
    }));

  // ユーザーの操作（タップ／クリック）をきっかけに全画面化する
  // （フォーム部品への操作は除外し、フォーカス・スクリーンキーボードを優先する）
  ['pointerup', 'click'].forEach(evt => {
    document.addEventListener(evt, tryEnterFullscreen, { passive: true });
  });

  // 念のため定期的にも確認するが、入力欄にフォーカスがある間はスキップする
  setInterval(() => tryEnterFullscreen(), 5000);

  // 別ウィンドウ/タブへの切り替えから戻ってきたときの復帰
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) tryEnterFullscreen();
  });
  window.addEventListener('focus', () => tryEnterFullscreen());

  // --- キー操作のブロック（最後の保険） ---
  // 注意: これはあくまで「ページ内でJSが検知できる範囲」の保険に過ぎない。
  // Ctrl+W / Ctrl+N / Alt+F4 / Alt+Tab / Ctrl+Alt+F1-F6 などはブラウザや
  // OSのウィンドウマネージャが直接処理するため、Webページ側のJavaScriptでは
  // 原理的にブロックできない。これらは
  //   ・kiosk-autostart.sh の --kiosk 起動 + Chrome企業ポリシー
  //   ・Cinnamonのショートカット無効化 (install.sh)
  //   ・X11のVTスイッチ無効化 (50-kiosk-no-vtswitch.conf)
  // という別レイヤーで対処している。ここではF11・F12・DevTools系ショートカット
  // など、ページ側で preventDefault が効くものだけを対象にする。
  document.addEventListener('keydown', (e) => {
    const key = e.key;
    const keyUpper = key ? key.toUpperCase() : '';
    if (key === 'Escape' || key === 'F11' || key === 'F12') {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.ctrlKey && e.shiftKey && ['I', 'J', 'C'].includes(keyUpper)) {
      e.preventDefault(); // DevTools系ショートカット
      e.stopPropagation();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && ['u', 'p'].includes(key.toLowerCase())) {
      e.preventDefault(); // view-source / print
      e.stopPropagation();
    }
  }, true);
})();
