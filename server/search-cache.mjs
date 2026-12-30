// Store completed reads only. Separate buffers keep a sliced string in a matching
// commit from retaining the entire --name-only log (up to 256 MiB).
const BLOCK = 100;

function pageOf(commits, refs) {
  const pageRefs = {};
  for (const commit of commits) if (refs[commit.hash]) pageRefs[commit.hash] = refs[commit.hash];
  return { commits, refs: pageRefs };
}

export function searchPage({ commits, refs, ...facets }, { query, scope, skip, limit }, start = 0) {
  const rows = commits.slice(skip - start, skip - start + limit);
  return {
    ...facets, ...pageOf(rows, refs), query, scope, skip, limit,
    total: facets.totals.commits, hasMore: skip + rows.length < facets.totals.commits,
  };
}

export function createSearchCache({ maxBytes = 12 * 1024 * 1024, maxEntries = 8, ttl = 30_000 } = {}) {
  const entries = new Map();
  let bytes = 0;
  let revision = null;

  function remove(key) {
    const old = entries.get(key);
    if (!old) return;
    clearTimeout(old.timer);
    bytes -= old.size;
    entries.delete(key);
  }

  function read(version, key, request) {
    // Keep just the active worktree and version. A slow previous read cannot
    // repopulate this cache once another worktree/version has been observed.
    if (version !== revision) {
      for (const id of entries.keys()) remove(id);
      revision = version;
    }
    const entry = entries.get(key);
    if (!entry) return null;
    if (entry.expires <= Date.now()) { remove(key); return null; }
    entries.delete(key);
    entries.set(key, entry);
    const { skip, limit } = request;
    const start = Math.floor(skip / BLOCK);
    const commits = [];
    const refs = {};
    for (let i = start; i < entry.blocks.length && i * BLOCK < skip + limit; i++) {
      const block = JSON.parse(entry.blocks[i].toString());
      commits.push(...block.commits);
      Object.assign(refs, block.refs);
    }
    const facets = JSON.parse(entry.facets.toString());
    return searchPage({ ...facets, commits, refs }, request, start * BLOCK);
  }

  function write(version, key, { commits, refs, ...summary }) {
    if (!version || revision !== version || maxEntries < 1) return;
    // Skip oversized payloads before allocating a second copy of a log.
    let characters = 0;
    for (const commit of commits) {
      characters += (commit.body?.length || 0) + (commit.subject?.length || 0);
      if (characters > maxBytes) return;
    }
    const facets = Buffer.from(JSON.stringify(summary));
    let size = facets.byteLength;
    if (size > maxBytes) return;
    const blocks = [];
    for (let i = 0; i < commits.length; i += BLOCK) {
      const block = Buffer.from(JSON.stringify(pageOf(commits.slice(i, i + BLOCK), refs)));
      size += block.byteLength;
      if (size > maxBytes) return;
      blocks.push(block);
    }
    remove(key);
    while (entries.size >= maxEntries || bytes + size > maxBytes) remove(entries.keys().next().value);
    const timer = setTimeout(() => remove(key), ttl);
    timer.unref();
    entries.set(key, { blocks, facets, size, expires: Date.now() + ttl, timer });
    bytes += size;
  }
  return { read, write };
}
