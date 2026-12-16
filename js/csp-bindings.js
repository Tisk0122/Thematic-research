'use strict';

(function () {
  const staticBindings = [
  { id: "static-193", event: "input", handler: function(event) { setAdminTextSize(this.value) } },
  { id: "static-1", event: "click", handler: function(event) { goToCheckout() } },
  { id: "static-2", event: "click", handler: function(event) { goToReturn() } },
  { id: "static-3", event: "click", handler: function(event) { checkoutGoBack() } },
  { id: "static-4", event: "click", handler: function(event) { checkoutButtonAction() } },
  { id: "static-5", event: "click", handler: function(event) { backFromCheckoutConfirm() } },
  { id: "static-6", event: "change", handler: function(event) { updateCheckoutConsentState() } },
  { id: "static-7", event: "click", handler: function(event) { finalizeCheckout() } },
  { id: "static-8", event: "click", handler: function(event) { goTo('top', true) } },
  { id: "static-9", event: "click", handler: function(event) { doCheckoutComplete() } },
  { id: "static-10", event: "click", handler: function(event) { deferDoorCompletion() } },
  { id: "static-11", event: "click", handler: function(event) { cancelWarnAutoReturn(); goTo('top') } },
  { id: "static-12", event: "click", handler: function(event) { goTo('top') } },
  { id: "static-13", event: "click", handler: function(event) { backFromReturnConfirm() } },
  { id: "static-14", event: "click", handler: function(event) { doReturnConfirm() } },
  { id: "static-15", event: "click", handler: function(event) { returnAuthGoNext() } },
  { id: "static-16", event: "click", handler: function(event) { returnAuthGoBack() } },
  { id: "static-17", event: "click", handler: function(event) { toggleCheck(1) } },
  { id: "static-18", event: "keydown", handler: function(event) { if(event.key==='Enter'||event.key===' ')event.preventDefault(),toggleCheck(1) } },
  { id: "static-19", event: "click", handler: function(event) { goToLogoutVerify() } },
  { id: "static-20", event: "click", handler: function(event) { toggleCheck(2) } },
  { id: "static-21", event: "keydown", handler: function(event) { if(event.key==='Enter'||event.key===' ')event.preventDefault(),toggleCheck(2) } },
  { id: "static-22", event: "click", handler: function(event) { toggleCheck(3) } },
  { id: "static-23", event: "keydown", handler: function(event) { if(event.key==='Enter'||event.key===' ')event.preventDefault(),toggleCheck(3) } },
  { id: "static-24", event: "click", handler: function(event) { goToDamageReport() } },
  { id: "static-25", event: "click", handler: function(event) { proceedToReturnDoor() } },
  { id: "static-26", event: "click", handler: function(event) { playDoorBtnThenProceed(this) } },
  { id: "static-27", event: "click", handler: function(event) { goTo('return-checklist') } },
  { id: "static-28", event: "click", handler: function(event) { openLogoutExampleModal() } },
  { id: "static-29", event: "click", handler: function(event) { startLogoutCameraCheck() } },
  { id: "static-30", event: "click", handler: function(event) { goTo('logout-guide') } },
  { id: "static-31", event: "click", handler: function(event) { confirmLogoutManually() } },
  { id: "static-32", event: "click", handler: function(event) { closeLogoutExampleModal(event) } },
  { id: "static-33", event: "click", handler: function(event) { showDamageTeacherGuide() } },
  { id: "static-34", event: "click", handler: function(event) { showDamageNoTeacherGuide() } },
  { id: "static-35", event: "click", handler: function(event) { proceedWithDamage() } },
  { id: "static-36", event: "click", handler: function(event) { proceedWithDamageNotReported() } },
  { id: "static-37", event: "click", handler: function(event) { doReturnComplete() } },
  { id: "static-38", event: "click", handler: function(event) { submitReturnRating(3) } },
  { id: "static-39", event: "click", handler: function(event) { submitReturnRating(2) } },
  { id: "static-40", event: "click", handler: function(event) { submitReturnRating(1) } },
  { id: "static-41", event: "click", handler: function(event) { returnRatingDoneToTop() } },
  { id: "static-42", event: "click", handler: function(event) { toggleTheme() } },
  { id: "static-43", event: "click", handler: function(event) { exitAdministratorFullscreen() } },
  { id: "static-45", event: "click", handler: function(event) { returnToBoardFromAdmin() } },
  { id: "static-46", event: "click", handler: function(event) { showView('overview') } },
  { id: "static-47", event: "click", handler: function(event) { showView('loans') } },
  { id: "static-48", event: "click", handler: function(event) { showView('recordings') } },
  { id: "static-49", event: "click", handler: function(event) { showView('failures') } },
  { id: "static-50", event: "click", handler: function(event) { showView('blacklist') } },
  { id: "static-51", event: "click", handler: function(event) { showView('users') } },
  { id: "static-52", event: "click", handler: function(event) { showView('email-verifications') } },
  { id: "static-53", event: "click", handler: function(event) { showView('stats') } },
  { id: "static-170", event: "click", handler: function(event) { showView('logs') } },
  { id: "static-54", event: "click", handler: function(event) { showView('audit') } },
  { id: "static-55", event: "click", handler: function(event) { showView('settings') } },
  { id: "static-56", event: "click", handler: function(event) { showView('remote') } },
  { id: "static-57", event: "click", handler: function(event) { showView('arduino') } },
  { id: "static-58", event: "click", handler: function(event) { showView('gas') } },
  { id: "static-59", event: "click", handler: function(event) { showView('docs') } },
  { id: "static-60", event: "click", handler: function(event) { loadOverview(); refreshHealthStatus(); } },
  { id: "static-61", event: "click", handler: function(event) { return runWithBtnLoading(this, () => loadLoansData(true)) } },
  { id: "static-62", event: "input", handler: function(event) { applyActiveFilter(); toggleSearchClear(this) } },
  { id: "static-63", event: "click", handler: function(event) { clearSearch('active-search', applyActiveFilter) } },
  { id: "static-64", event: "change", handler: function(event) { applyActiveFilter() } },
  { id: "static-65", event: "click", handler: function(event) { confirmClearData('history') } },
  { id: "static-66", event: "input", handler: function(event) { applyHistoryFilter(true); toggleSearchClear(this) } },
  { id: "static-67", event: "click", handler: function(event) { clearSearch('history-search', () => applyHistoryFilter(true)) } },
  { id: "static-68", event: "change", handler: function(event) { applyHistoryFilter(true); saveFilterState('history') } },
  { id: "static-70", event: "click", handler: function(event) { rescanStorage(this) } },
  { id: "static-71", event: "click", handler: function(event) { return runWithBtnLoading(this, loadRecordings) } },
  { id: "static-72", event: "click", handler: function(event) { showMaintenanceDialog() } },
  { id: "static-73", event: "click", handler: function(event) { return runWithBtnLoading(this, loadFailures) } },
  { id: "static-74", event: "click", handler: function(event) { addFailureManual(this) } },
  { id: "static-76", event: "input", handler: function(event) { applyFailuresFilter(); toggleSearchClear(this) } },
  { id: "static-77", event: "click", handler: function(event) { clearSearch('fail-search', applyFailuresFilter) } },
  { id: "static-78", event: "change", handler: function(event) { applyFailuresFilter() } },
  { id: "static-80", event: "click", handler: function(event) { return runWithBtnLoading(this, loadBlacklist) } },
  { id: "static-81", event: "click", handler: function(event) { addBlacklist(this) } },
  { id: "static-83", event: "input", handler: function(event) { renderBlacklist(true); toggleSearchClear(this) } },
  { id: "static-84", event: "click", handler: function(event) { clearSearch('bl-search', () => renderBlacklist(true)) } },
  { id: "static-85", event: "change", handler: function(event) { renderBlacklist(true); saveFilterState('blacklist') } },
  { id: "static-88", event: "click", handler: function(event) { return runWithBtnLoading(this, loadUsers) } },
  { id: "static-89", event: "input", handler: function(event) { renderUsers(true); toggleSearchClear(this) } },
  { id: "static-90", event: "click", handler: function(event) { clearSearch('users-search', () => renderUsers(true)) } },
  { id: "static-91", event: "change", handler: function(event) { renderUsers(true) } },
  { id: "static-92", event: "click", handler: function(event) { return runWithBtnLoading(this, loadEmailVerifications) } },
  { id: "static-93", event: "submit", handler: function(event) { searchEmailVerifications(event) } },
  { id: "static-94", event: "change", handler: function(event) { renderEmailVerifications(true) } },
  { id: "static-95", event: "click", handler: function(event) { toggleDoorPoll() } },
  { id: "static-96", event: "click", handler: function(event) { return runWithBtnLoading(this, fetchAllDoorStatus) } },
  { id: "static-97", event: "click", handler: function(event) { openAllDoors(this) } },
  { id: "static-98", event: "click", handler: function(event) { loadCloudSyncStatus() } },
  { id: "static-99", event: "input", handler: function(event) { filterSettings(this.value) } },
  { id: "static-100", event: "click", handler: function(event) { clearSettingsSearch() } },
  { id: "static-104", event: "change", handler: function(event) { handleTestModeChange() } },
  { id: "static-105", event: "change", handler: function(event) { handleOperatingModeChange('maintenance'); updateGlobalSuspensionStatus() } },
  { id: "static-106", event: "change", handler: function(event) { handleOperatingModeChange('suspension'); updateGlobalSuspensionStatus() } },
  { id: "static-107", event: "input", handler: function(event) { markSettingsDirty(); updateGlobalSuspensionStatus() } },
  { id: "static-108", event: "change", handler: function(event) { updateSettingsUI() } },
  { id: "static-109", event: "click", handler: function(event) { addEmailPatternUI() } },
  { id: "static-110", event: "change", handler: function(event) { markSettingsDirty() } },
  { id: "static-112", event: "click", handler: function(event) { sendTestEmailUI('instant', this) } },
  { id: "static-113", event: "click", handler: function(event) { addTeacherReportTimeUI() } },
  { id: "static-114", event: "click", handler: function(event) { sendTestEmailUI('teacherReport', this) } },
  { id: "static-116", event: "click", handler: function(event) { window.location.assign('board.html') } },
  { id: "static-118", event: "click", handler: function(event) { applyDoorUnlockAll() } },
  { id: "static-120", event: "click", handler: function(event) { saveSettings() } },
  { id: "static-121", event: "click", handler: function(event) { openSettingsRestoreDialog() } },
  { id: "static-122", event: "click", handler: function(event) { runSettingsBackupNow(this) } },
  { id: "static-123", event: "change", handler: function(event) { importSettings(event) } },
  { id: "static-124", event: "click", handler: function(event) { changeAdminPassword(this) } },
  { id: "static-125", event: "click", handler: function(event) { return runWithBtnLoading(this, loadSpreadsheetSyncStatus) } },
  { id: "static-126", event: "click", handler: function(event) { runManualSpreadsheetSync(this) } },
  { id: "static-127", event: "click", handler: function(event) { runManualBackup() } },
  { id: "static-128", event: "click", handler: function(event) { runIntegrityCheck(this) } },
  { id: "static-129", event: "click", handler: function(event) { runIntegrityRepair(this) } },
  { id: "static-130", event: "click", handler: function(event) { confirmClearData('active') } },
  { id: "static-131", event: "change", handler: function(event) { loadAnalyticsSummary() } },
  { id: "static-132", event: "click", handler: function(event) { loadAnalyticsSummary() } },
  { id: "static-135", event: "click", handler: function(event) { loadAnalyticsLogEntries({force:true}) } },
  { id: "static-136", event: "change", handler: function(event) { loadAnalyticsLogEntries({resetPage:true,force:true}) } },
  { id: "static-137", event: "click", handler: function(event) { loadAnalyticsLogEntries({resetPage:true,force:true}) } },
  { id: "static-138", event: "click", handler: function(event) { changeAnalyticsLogPage(-1) } },
  { id: "static-139", event: "click", handler: function(event) { changeAnalyticsLogPage(1) } },
  { id: "static-140", event: "click", handler: function(event) { loadRemoteSettingsView() } },
  { id: "static-141", event: "click", handler: function(event) { rsPollNow() } },
  { id: "static-142", event: "click", handler: function(event) { rsSaveConfig() } },
  { id: "static-143", event: "click", handler: function(event) { loadAuditLog() } },
  { id: "static-144", event: "input", handler: function(event) { filterAuditLog(); toggleSearchClear(this) } },
  { id: "static-145", event: "click", handler: function(event) { clearSearch('audit-search-input', filterAuditLog) } },
  { id: "static-147", event: "click", handler: function(event) { loadDoc('SPECIFICATION', this) } },
  { id: "static-148", event: "click", handler: function(event) { loadDoc('GUIDE', this) } },
  { id: "static-149", event: "click", handler: function(event) { returnToBoardFromLogin() } },
  { id: "static-150", event: "click", handler: function(event) { event.preventDefault(); closeDialog('settings-restore-overlay'); document.getElementById('import-file-input').click(); } },
  { id: "static-151", event: "click", handler: function(event) { closeDialog('settings-restore-overlay') } },
  { id: "static-152", event: "click", handler: function(event) { restoreSelectedSettingsBackup(this) } },
  { id: "static-153", event: "click", handler: function(event) { closeDialog('db-backup-inspect-overlay') } },
  { id: "static-154", event: "click", handler: function(event) { closeDialog('edit-history-overlay') } },
  { id: "static-155", event: "click", handler: function(event) { submitEditHistory(this) } },
  { id: "static-156", event: "click", handler: function(event) { closeDialog('edit-user-overlay') } },
  { id: "static-157", event: "click", handler: function(event) { submitEditUser(this) } },
  { id: "static-158", event: "click", handler: function(event) { closeDialog('maintenance-overlay') } },
  { id: "static-159", event: "click", handler: function(event) { submitMaintenance(this) } },
  { id: "static-160", event: "click", handler: function(event) { closeVideoPlayer() } },
  { id: "static-166", event: "click", handler: function(event) { applyTestModeScenario() } },
  { id: "static-167", event: "change", handler: function(event) { updateTestModeScenarioControls() } },
  { id: "static-168", event: "click", handler: function(event) { clearSyncError(this) } },
  { id: "static-169", event: "click", handler: function(event) { clearAuditLog(this) } },
  { id: "static-171", event: "change", handler: function(event) { onAnalyticsLogPeriodChange() } },
  { id: "static-172", event: "change", handler: function(event) { loadAnalyticsLogEntries({resetPage:true,force:true}) } },
  { id: "static-173", event: "click", handler: function(event) { loadAnalyticsLogEntries({resetPage:true,force:true}) } },
  { id: "static-174", event: "keydown", handler: function(event) { if (event.key === 'Enter') { event.preventDefault(); loadAnalyticsLogEntries({resetPage:true,force:true}); } } },
  { id: "static-175", event: "change", handler: function(event) { applyGlobalSuspensionUntil() } },
  { id: "static-176", event: "click", handler: function(event) { applyGlobalSuspensionUntil() } },
  { id: "static-177", event: "click", handler: function(event) { clearGlobalSuspension() } },
  { id: "static-178", event: "change", handler: function(event) { onHistoryGradeChange() } },
  { id: "static-179", event: "change", handler: function(event) { applyHistoryFilter(true); saveFilterState('history') } },
  { id: "static-180", event: "change", handler: function(event) { applyHistoryFilter(true); saveFilterState('history') } },
  { id: "static-181", event: "click", handler: function(event) { clearHistoryFilters() } },
  { id: "static-182", event: "change", handler: function(event) { onActiveGradeChange() } },
  { id: "static-183", event: "change", handler: function(event) { applyActiveFilter(); saveFilterState('active') } },
  { id: "static-184", event: "change", handler: function(event) { applyActiveFilter(); saveFilterState('active') } },
  { id: "static-185", event: "click", handler: function(event) { clearActiveFilters() } },
  { id: "static-186", event: "input", handler: function(event) { applyRecordingFilter(true); toggleSearchClear(this) } },
  { id: "static-187", event: "change", handler: function(event) { onRecGradeChange() } },
  { id: "static-188", event: "change", handler: function(event) { applyRecordingFilter(true); saveFilterState('recordings') } },
  { id: "static-189", event: "change", handler: function(event) { applyRecordingFilter(true); saveFilterState('recordings') } },
  { id: "static-190", event: "change", handler: function(event) { applyRecordingFilter(true); saveFilterState('recordings') } },
  { id: "static-191", event: "click", handler: function(event) { clearRecordingFilters() } },
  { id: "static-192", event: "change", handler: function(event) { applyHistoryFilter(true); saveFilterState('history') } }
  ];

  for (const binding of staticBindings) {
    document.querySelectorAll('[data-csp-' + binding.event + '-id="' + binding.id + '"]').forEach(element => {
      element.addEventListener(binding.event, binding.handler);
    });
  }

  const actionHandlers = {
    'select-email-pattern': { event: 'click', run: element => window.selectEmailPattern(Number(element.dataset.index), true) },
    'go-to-top': { event: 'click', run: () => window.goTo('top') },
    'load-return-list': { event: 'click', run: () => window.loadReturnList() },
    'load-overview': { event: 'click', run: () => window.loadOverview() },
    'force-return-loan': { event: 'click', run: element => window.forceReturnLoanById(element.dataset.loanId, element) },
    'complete-prepared-checkout': { event: 'click', run: element => window.completePreparedCheckoutById(element.dataset.loanId, element) },
    'edit-history': { event: 'click', run: element => window.openEditHistoryById(element.dataset.historyId) },
    'delete-history': { event: 'click', run: element => window.deleteHistoryEntry(element.dataset.historyId, element) },
    'resolve-failure': { event: 'click', run: element => window.resolveFailure(element.dataset.deviceId, element) },
    'remove-blacklist': { event: 'click', run: element => window.removeBlacklistById(element.dataset.rowId, element) },
    'edit-user': { event: 'click', run: element => window.openEditUserById(element.dataset.rowId) },
    'delete-user': { event: 'click', run: element => window.deleteUserRecordById(element.dataset.rowId, element) },
    'mark-storage-root': { event: 'click', run: element => window.markStorageRoot(element, JSON.parse(element.dataset.root)) },
    'play-recording': { event: 'click', run: element => window.playRecording(element.dataset.sessionId) },
    'delete-recording': { event: 'click', run: element => window.deleteRecording(element.dataset.sessionId, element) },
    'manual-unlock-door': { event: 'click', run: element => window.manualUnlockDoor(element.dataset.deviceId, element) },
    'toggle-filter-panel': { event: 'click', run: element => window.toggleFilterPanel(element) },
    'step-admin-filter-date': {
      event: 'click',
      run: element => window.stepAdminFilterDate(element.dataset.filterDateId, Number(element.dataset.dayStep))
    },
    'collect-email-patterns': {
      event: 'input',
      run: () => {
        window.collectEmailPatterns();
        window.markSettingsDirty();
      }
    },
    'remove-email-pattern': { event: 'click', run: element => window.removeEmailPattern(Number(element.dataset.index)) },
    'set-teacher-report-time': { event: 'change', run: element => window.setTeacherReportTimeFromInput(element) },
    'remove-teacher-report-time': { event: 'click', run: element => window.removeTeacherReportTime(Number(element.dataset.index)) },
    'mark-settings-dirty': { event: 'input', run: () => window.markSettingsDirty() },
    'enable-settings-restore': {
      event: 'change',
      run: () => { document.getElementById('settings-restore-confirm-btn').disabled = false; }
    },
    'toggle-backup-json': {
      event: 'click',
      run: (element, event) => {
        event.preventDefault();
        const details = element.nextElementSibling;
        details.style.display = details.style.display === 'none' ? 'block' : 'none';
      }
    },
    'inspect-backup': {
      event: 'click',
      run: element => window.inspectBackupUI(element.dataset.backupName, element.dataset.location, element)
    },
    'restore-backup': {
      event: 'click',
      run: element => window.restoreDatabaseBackup(element.dataset.backupName, element.dataset.location, element)
    },
    'delete-backup': {
      event: 'click',
      run: element => window.deleteBackup(element.dataset.backupName, element.dataset.location, element)
    },
    'select-stats-bar': { event: 'click', run: element => window.selectStatsBar(element, element.dataset.detailId) },
    'refresh-grade-class-usage': { event: 'change', run: () => window.loadGradeClassUsage() },
    'set-audit-filter': { event: 'click', run: element => window.setAuditFilter(element.dataset.filterAction) },
    'toggle-audit-row': { event: 'click', run: element => window.toggleAuditRow(element.dataset.rowId) }
  };

  function dispatchAction(event) {
    if (!(event.target instanceof Element)) return;
    const element = event.target.closest('[data-csp-action]');
    if (!element) return;
    const action = actionHandlers[element.dataset.cspAction];
    if (!action) {
      console.error('CSP action is not registered:', element.dataset.cspAction);
      return;
    }
    if (action.event !== event.type) return;
    action.run(element, event);
  }

  for (const eventName of ['click', 'change', 'input']) {
    document.addEventListener(eventName, dispatchAction);
  }

  // role="button" の非ボタン要素はフォーカスできても Enter/Space が届かないため、
  // click アクションだけを明示的にキーボードからも発火させる。
  document.addEventListener('keydown', event => {
    if (!document.body || document.body.dataset.page !== 'admin') return;
    if (event.key !== 'Enter' && event.key !== ' ') return;
    if (!(event.target instanceof Element)) return;
    const element = event.target.closest('[data-csp-action][role="button"][tabindex]');
    if (!element || /^(BUTTON|A|INPUT|SELECT|TEXTAREA)$/.test(element.tagName)) return;
    const action = actionHandlers[element.dataset.cspAction];
    if (!action || action.event !== 'click') return;
    event.preventDefault();
    action.run(element, event);
  });
})();
