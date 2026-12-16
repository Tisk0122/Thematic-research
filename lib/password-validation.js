'use strict';

function validatePasswordConfirmation(newPassword, requestBody) {
  if (!Object.prototype.hasOwnProperty.call(requestBody, 'confirmPassword')) return null;

  const { confirmPassword } = requestBody;
  if (typeof confirmPassword === 'string' && newPassword === confirmPassword) return null;
  return {
    status: 400,
    body: {
      ok: false,
      error: '2つのパスワードが一致しません。入力内容を確認してください。',
      code: 'PASSWORD_MISMATCH',
      field: 'confirmPassword'
    }
  };
}

module.exports = { validatePasswordConfirmation };
