'use strict';

function returnToBoardFromLogin() {
  location.href = 'board.html';
}

function returnToBoardFromAdmin() {
  if (typeof logoutAdmin === 'function') {
    logoutAdmin({ redirectTo: 'board.html' });
  } else {
    location.href = 'board.html';
  }
}
