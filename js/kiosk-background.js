'use strict';

(() => {
  const canvas = document.getElementById('kiosk-background');
  if (!canvas) return;

  const context = canvas.getContext('2d', { alpha: false });
  if (!context) return;

  canvas.width = 1;
  canvas.height = 1;
  context.fillStyle = '#fff';
  context.fillRect(0, 0, 1, 1);
})();
