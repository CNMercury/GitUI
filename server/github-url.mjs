const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const SCP_REMOTE_RE = /^(?:[^@\s/:]+@)?(?:www\.)?github\.com:([^/\s]+)\/([^/\s]+?)\/?$/i;

function toCanonical(ownerInput, repoInput) {
  let owner = String(ownerInput ?? '').trim();
  let repo = String(repoInput ?? '').trim();
  try { owner = decodeURIComponent(owner); repo = decodeURIComponent(repo); } catch { return null; }
  if (repo.toLowerCase().endsWith('.git')) repo = repo.slice(0, -4);
  if (!OWNER_RE.test(owner) || !REPO_RE.test(repo) || repo === '.' || repo === '..') return null;
  return { owner, repo, fullName: owner + '/' + repo, webUrl: 'https://github.com/' + owner + '/' + repo };
}

/**
 * Parse GitHub remote addresses in HTTPS, SSH, git:// and SCP-like forms.
 * Only github.com is accepted; embedded credentials and sub-paths are rejected.
 */
export function parseGitHubRemoteUrl(input) {
  const raw = String(input ?? '').trim();
  if (!raw || raw.length > 2048) return null;
  const scp = raw.match(SCP_REMOTE_RE);
  if (scp) return toCanonical(scp[1], scp[2]);
  let url;
  try { url = new URL(raw); } catch { return null; }
  const protocol = url.protocol.toLowerCase();
  if (!['https:', 'http:', 'ssh:', 'git:', 'git+ssh:'].includes(protocol)) return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (host !== 'github.com') return null;
  if (url.search || url.hash) return null;
  if (url.password) return null;
  // HTTPS URLs with embedded credentials are ambiguous and may leak tokens. SSH uses the conventional git user.
  if (url.username && !((protocol === 'ssh:' || protocol === 'git+ssh:' || protocol === 'git:') && url.username.toLowerCase() === 'git')) return null;
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length !== 2) return null;
  return toCanonical(parts[0], parts[1]);
}
