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

const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@"'<>]+)@/gi;
const URL_QUERY_SECRET_RE = /([?&](?:access_token|auth|token|api_key|apikey|password|passwd|secret)=)[^&\s]*/gi;

/**
 * True when a URL embeds credentials in userinfo or in a secret query parameter.
 * The conventional SSH login name `git@` is not a credential, so it is allowed.
 */
export function hasEmbeddedUrlCredentials(value) {
  const text = String(value ?? '');
  if (!text) return false;
  // Scan the whole value rather than treating every long string as a
  // credential: URL callers enforce their own 4096-character limit, while the
  // bridge may legitimately receive long commit messages and other arguments.
  URL_USERINFO_RE.lastIndex = 0;
  let match;
  while ((match = URL_USERINFO_RE.exec(text))) {
    const scheme = match[1].slice(0, -3).toLowerCase();
    const userinfo = match[2];
    if (scheme === 'ssh' || scheme === 'git+ssh') {
      if (userinfo.includes(':') || userinfo.toLowerCase() !== 'git') return true;
      continue;
    }
    return true;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) && /(?:^|[?&])(?:access_token|auth|token|api_key|apikey|password|passwd|secret)=[^&\s]+/i.test(text)) return true;
  return false;
}

/** Redact credentials from a remote URL before returning it to the browser. */
export function sanitizeRemoteUrl(value) {
  return String(value ?? '')
    .replace(URL_USERINFO_RE, (match, prefix, userinfo) => {
      const scheme = prefix.slice(0, -3).toLowerCase();
      if ((scheme === 'ssh' || scheme === 'git+ssh') && !userinfo.includes(':') && userinfo.toLowerCase() === 'git') return match;
      return prefix + '***@';
    })
    .replace(URL_QUERY_SECRET_RE, '$1***');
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
  text = text.replace(URL_USERINFO_RE, '$1***@');
  text = text.replace(/(\/\/)[^\s/@]+@/g, '$1***@');
  text = text.replace(URL_QUERY_SECRET_RE, '$1***');
  const secrets = Array.isArray(options.secrets) ? options.secrets : [];
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 4) text = text.split(secret).join('***');
  }
  const home = os.homedir();
  if (home && home.length > 2) text = text.split(home).join('~');
  // Never expose absolute filesystem paths in errors or logs. Quoted paths are
  // handled first so spaces inside them are removed as one token.
  text = text.replace(/\bfile:\/\/\/?[^\s"'`<>|)]+/gi, 'file://<path>');
  text = text.replace(/(["'])((?:[A-Za-z]:[\\/]|\\\\|\/(?!\/))[^"'\r\n]*)\1/g, '$1<path>$1');
  text = text.replace(/(^|[^A-Za-z0-9])[A-Za-z]:[\\/][^\s"'`<>|)\]]+/g, '$1<path>');
  text = text.replace(/\\\\[^\s"'`<>|)\]]+/g, '<path>');
  text = text.replace(/(^|[\s"'`(=,;:\[])\/(?!\/)[^\s"'`<>|)\]]+/g, '$1<path>');
  text = text.trim();
  if (text.length > maxLength) text = text.slice(0, maxLength) + '…';
  return text;
}
