import { randomBytes, timingSafeEqual } from 'node:crypto';
import os from 'node:os';

/** Per-process session token for state-changing HTTP requests. */
export function createSessionToken() {
  return randomBytes(32).toString('base64url');
}

export function sessionTokenMatches(expected, supplied) {
  if (typeof expected !== 'string' || typeof supplied !== 'string' || expected.length === 0) return false;
  const left = Buffer.from(expected, 'utf8');
  const right = Buffer.from(supplied, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Remove credentials and noisy control sequences from text that may be shown
 * to the browser or written to logs. This is deliberately pattern based: it
 * is the last line of defence, not a substitute for not collecting secrets.
 */
export function sanitizeErrorText(value, options = {}) {
  const maxLength = Number.isFinite(options.maxLength) && options.maxLength > 0 ? options.maxLength : 4000;
  let text = String(value ?? '');
  text = text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  text = text.replace(/\b((?:proxy-)?authorization|(?:set-)?cookie)\s*[:=]\s*[^\r\n]+/gi, '$1: ***');
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***');
  text = text.replace(/\bBasic\s+[A-Za-z0-9+/=]{8,}/gi, 'Basic ***');
  text = text.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{16,})\b/g, '***');
  text = text.replace(/\bx-access-token\s*:\s*[^\s"']+/gi, 'x-access-token:***');
  text = text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@');
  text = text.replace(/([?&](?:access_token|auth|token|api_key|apikey|password|passwd|secret)=)[^&\s]*/gi, '$1***');
  const secrets = Array.isArray(options.secrets) ? options.secrets : [];
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) text = text.split(secret).join('***');
  }
  const home = os.homedir();
  if (home && home.length > 2) text = text.split(home).join('~');
  text = text.trim();
  if (text.length > maxLength) text = text.slice(0, maxLength) + '…';
  return text;
}
