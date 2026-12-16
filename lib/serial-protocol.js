'use strict';

function parseTaggedReply(reply) {
  if (typeof reply !== 'string') return null;
  const match = /^([a-f0-9]{24})\|([\s\S]*)$/i.exec(reply);
  if (!match) return null;
  return { requestId: match[1].toLowerCase(), message: match[2] };
}

function encodeCommand(command, requestId) {
  if (typeof command !== 'string' || typeof requestId !== 'string' || !/^[a-f0-9]{24}$/i.test(requestId)) {
    throw new TypeError('Invalid serial command or request ID');
  }
  const body = `${command}@${requestId}`;
  let sum = 0;
  for (let i = 0; i < body.length; i++) sum += body.charCodeAt(i);
  return `${body}:${(sum % 16).toString(16).toUpperCase()}\n`;
}

function encodeLegacyCommand(command) {
  if (typeof command !== 'string') {
    throw new TypeError('Invalid serial command');
  }
  let sum = 0;
  for (let i = 0; i < command.length; i++) sum += command.charCodeAt(i);
  return `${command}:${(sum % 16).toString(16).toUpperCase()}\n`;
}

// 応答IDで要求を特定した後、応答形式もコマンド種別に照らして確認する。
function replyMatchesCommand(command, reply) {
  if (typeof reply !== 'string') return false;
  const kind = String(command || '').charAt(0);
  if (kind === 'd') return reply.startsWith('{');
  if (kind === 's') return reply === 'open' || reply === 'closed' || reply === 'unknown';
  if (kind === 'o' || kind === 'u') return reply === 'ok' || reply === 'err';
  // 未知のコマンドは従来どおり受け入れる（将来の拡張で応答形式を限定しない）。
  return true;
}

function findPendingReplyIndex(pending, requestId, reply) {
  if (!Array.isArray(pending)) return -1;
  if (requestId === null) {
    if (pending.length !== 1) return -1;
    const entry = pending[0];
    return entry && replyMatchesCommand(entry.cmd, reply) ? 0 : -1;
  }
  if (typeof requestId !== 'string') return -1;
  return pending.findIndex(entry =>
    entry && entry.requestId === requestId && replyMatchesCommand(entry.cmd, reply)
  );
}

module.exports = {
  encodeCommand,
  encodeLegacyCommand,
  findPendingReplyIndex,
  parseTaggedReply,
  replyMatchesCommand
};
