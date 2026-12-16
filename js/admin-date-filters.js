'use strict';

(function () {
  const dateRangeFields = {
    'active-date-range': ['active-date-from', 'active-date-to'],
    'history-date-range': ['history-date-from', 'history-date-to'],
    'rec-date-range': ['rec-date-from', 'rec-date-to']
  };
  const dateRangePairs = [
    { from: 'active-date-from', to: 'active-date-to' },
    { from: 'history-date-from', to: 'history-date-to' },
    { from: 'rec-date-from', to: 'rec-date-to' },
    { from: 'analytics-log-from-date', to: 'analytics-log-to-date' }
  ];
  const dateRangePairByInput = new Map();
  dateRangePairs.forEach(pair => {
    dateRangePairByInput.set(pair.from, pair);
    dateRangePairByInput.set(pair.to, pair);
  });
  function parseDateValue(value) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || '');
    if (!match) return null;
    const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
    if (date.getFullYear() !== Number(match[1]) ||
        date.getMonth() !== Number(match[2]) - 1 ||
        date.getDate() !== Number(match[3])) return null;
    return date;
  }

  function formatDateValue(date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  }

  function syncAdminFilterDateRange(inputId) {
    const pair = dateRangePairByInput.get(inputId);
    if (!pair) return false;

    const fromInput = document.getElementById(pair.from);
    const toInput = document.getElementById(pair.to);
    if (!fromInput || !toInput) return false;

    const fromDate = parseDateValue(fromInput.value);
    const toDate = parseDateValue(toInput.value);
    const fromPicker = fromInput._flatpickr;
    const toPicker = toInput._flatpickr;

    // Flatpickrの minDate / maxDate だけを連動させ、入力済みの値は勝手に消さない。
    // 範囲が逆転している場合は呼び出し側でエラーを表示し、利用者が修正できる。
    if (toPicker && typeof toPicker.set === 'function') toPicker.set('minDate', fromDate || null);
    if (fromPicker && typeof fromPicker.set === 'function') fromPicker.set('maxDate', toDate || null);
    return true;
  }

  function setAdminFilterDateValue(input, value) {
    if (!input) {
      console.error('日付フィルターの入力欄が見つかりません。');
      return false;
    }
    if (input._flatpickr) input._flatpickr.setDate(value || '', false, 'Y-m-d');
    else input.value = value || '';
    syncAdminFilterDateRange(input.id);
    return true;
  }

  function initializeDatePickers() {
    if (typeof window.flatpickr !== 'function' || !window.flatpickr.l10ns?.ja) {
      console.error('Flatpickrまたは日本語ロケールを読み込めませんでした。日付欄は標準表示のままです。');
      return;
    }

    document.querySelectorAll('[data-filter-date-picker]').forEach(input => {
      const label = Array.from(document.querySelectorAll('label[for]'))
        .find(candidate => candidate.htmlFor === input.id);
      window.flatpickr(input, {
        locale: window.flatpickr.l10ns.ja,
        dateFormat: 'Y-m-d',
        altInput: true,
        altFormat: 'Y年n月j日',
        ariaDateFormat: 'Y年n月j日',
        allowInput: false,
        disableMobile: true,
        monthSelectorType: 'static',
        position: 'auto',
        animate: false,
        onReady: (_selectedDates, _dateString, instance) => {
          if (!instance.altInput) return;
          const accessibleLabel = input.getAttribute('aria-label') || label?.textContent.trim() || '日付';
          instance.altInput.id = `${input.id}-display`;
          instance.altInput.setAttribute('aria-label', accessibleLabel);
          instance.altInput.autocomplete = 'off';
          instance.altInput.inputMode = 'none';
          instance.altInput.placeholder = input.getAttribute('placeholder') || '日付を選択';
          instance.altInput.setAttribute('aria-haspopup', 'dialog');
          instance.altInput.setAttribute('aria-expanded', 'false');
          if (instance.calendarContainer) {
            instance.calendarContainer.id = `${input.id}-calendar`;
            instance.calendarContainer.setAttribute('role', 'dialog');
            instance.calendarContainer.setAttribute('aria-label', `${accessibleLabel}を選択`);
            instance.altInput.setAttribute('aria-controls', instance.calendarContainer.id);
          }
          if (label) label.htmlFor = instance.altInput.id;
        },
        onChange: () => {
          syncAdminFilterDateRange(input.id);
        },
        onOpen: (_selectedDates, _dateString, instance) => {
          instance.altInput?.setAttribute('aria-expanded', 'true');
        },
        onClose: (_selectedDates, _dateString, instance) => {
          instance.altInput?.setAttribute('aria-expanded', 'false');
        }
      });
    });

    dateRangePairs.forEach(pair => syncAdminFilterDateRange(pair.from));
  }

  function updateDate(input, date) {
    return setAdminFilterDateValue(input, formatDateValue(date));
  }

  function stepAdminFilterDate(filterId, step) {
    if (step !== -1 && step !== 1) {
      console.error('日付移動の単位が不正です:', step);
      return;
    }

    const fieldIds = dateRangeFields[filterId];
    if (!fieldIds) {
      console.error('日付移動の対象が不正です:', filterId);
      return;
    }
    const fields = fieldIds.map(id => document.getElementById(id));
    if (fields.some(input => !input)) {
      console.error('日付範囲の入力欄が見つかりません:', filterId);
      return;
    }

    const dates = fields.map(input => parseDateValue(input.value));
    if (!dates[0] && !dates[1]) {
      const today = new Date();
      today.setDate(today.getDate() + step);
      dates[0] = new Date(today);
      dates[1] = new Date(today);
    } else {
      dates.forEach(date => {
        if (date) date.setDate(date.getDate() + step);
      });
    }

    fields.forEach((input, index) => {
      if (dates[index]) updateDate(input, dates[index]);
    });
    syncAdminFilterDateRange(fieldIds[0]);
    fields[1].dispatchEvent(new Event('change', { bubbles: true }));
  }

  window.setAdminFilterDateValue = setAdminFilterDateValue;
  window.syncAdminFilterDateRange = syncAdminFilterDateRange;
  window.stepAdminFilterDate = stepAdminFilterDate;
  initializeDatePickers();
})();
