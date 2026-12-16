'use strict';

function buildBoardTodayActivities(history, isSameDay) {
  const activities = [];
  (history || []).forEach(loan => {
    if (loan.status === '貸出中' && isSameDay(loan.checkoutTime)) {
      activities.push({
        type: 'checkout',
        deviceId: loan.deviceId || '',
        name: loan.name || '',
        grade: loan.grade || '',
        className: loan.className || '',
        attendanceNumber: loan.attendanceNumber || '',
        occurredAt: loan.checkoutTime
      });
    }
    if (loan.status !== '貸出中' && isSameDay(loan.returnTime)) {
      activities.push({
        type: 'return',
        deviceId: loan.deviceId || '',
        name: loan.name || '',
        grade: loan.grade || '',
        className: loan.className || '',
        attendanceNumber: loan.attendanceNumber || '',
        occurredAt: loan.returnTime,
        overdue: loan.status === '延滞返却'
      });
    }
  });
  activities.sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt));
  return activities;
}

module.exports = { buildBoardTodayActivities };
