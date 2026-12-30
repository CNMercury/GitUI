export interface DiffLine {
  kind: 'add' | 'del' | 'context' | 'meta';
  text: string;
  oldNo: number | null;
  newNo: number | null;
}

export interface DiffHunk {
  header: string;
  lines: DiffLine[];
  changeIndexes: number[];
  combined: boolean;
}

export interface DiffFile {
  oldPath: string | null;
  newPath: string | null;
  displayPath: string;
  hunks: DiffHunk[];
  isBinary: boolean;
  isNew: boolean;
  isDeleted: boolean;
  additions: number;
  deletions: number;
  header: string;
}

export interface ParsedPatch { files: DiffFile[]; rowCount: number; additions: number; deletions: number; }

function cleanPath(raw: string): string {
  let value = raw.split('\t')[0].trim();
  if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
  if (value === '/dev/null') return value;
  if (value.startsWith('a/') || value.startsWith('b/')) value = value.slice(2);
  return value;
}

function makeFile(header: string): DiffFile {
  return { oldPath: null, newPath: null, displayPath: '', hunks: [], isBinary: false, isNew: false, isDeleted: false, additions: 0, deletions: 0, header };
}

export function parsePatch(patch: string): ParsedPatch {
  const files: DiffFile[] = [];
  if (!patch) return { files, rowCount: 0, additions: 0, deletions: 0 };
  const raw = patch.replace(/\r\n/g, '\n').split('\n');
  let file: DiffFile | null = null;
  let hunk: DiffHunk | null = null;
  let oldNo: number | null = null;
  let newNo: number | null = null;
  let combined = false;
  for (let i = 0; i < raw.length; i++) {
    const line = raw[i];
    if (line.startsWith('diff --git ') || line.startsWith('diff --cc ')) {
      file = makeFile(line);
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) {
      if (!line.trim()) continue;
      file = makeFile('');
      files.push(file);
    }
    if (hunk) {
      if (line.startsWith('@@')) {
        const normal = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
        combined = !normal;
        const plus = /\+(\d+)(?:,\d+)?/.exec(line);
        oldNo = normal ? Number(normal[1]) : null;
        newNo = normal ? Number(normal[2]) : (plus ? Number(plus[1]) : null);
        hunk = { header: line, lines: [], changeIndexes: [], combined };
        file.hunks.push(hunk);
        continue;
      }
      if (line.startsWith('\\')) {
        hunk.lines.push({ kind: 'meta', text: line, oldNo: null, newNo: null });
        continue;
      }
      if (i === raw.length - 1 && line === '') continue;
      if (line.startsWith('+')) {
        file.additions += 1;
        hunk.changeIndexes.push(hunk.lines.length);
        hunk.lines.push({ kind: 'add', text: line.slice(1), oldNo: null, newNo });
        if (newNo !== null) newNo += 1;
      } else if (line.startsWith('-')) {
        file.deletions += 1;
        hunk.changeIndexes.push(hunk.lines.length);
        hunk.lines.push({ kind: 'del', text: line.slice(1), oldNo, newNo: null });
        if (oldNo !== null) oldNo += 1;
      } else if (line.startsWith(' ')) {
        hunk.lines.push({ kind: 'context', text: line.slice(1), oldNo, newNo });
        if (oldNo !== null) oldNo += 1;
        if (newNo !== null) newNo += 1;
      } else {
        hunk.lines.push({ kind: 'meta', text: line, oldNo: null, newNo: null });
      }
      continue;
    }
    if (line.startsWith('@@')) {
      const normal = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      combined = !normal;
      const plus = /\+(\d+)(?:,\d+)?/.exec(line);
      oldNo = normal ? Number(normal[1]) : null;
      newNo = normal ? Number(normal[2]) : (plus ? Number(plus[1]) : null);
      hunk = { header: line, lines: [], changeIndexes: [], combined };
      file.hunks.push(hunk);
      continue;
    }
    if (line.startsWith('--- ')) { file.oldPath = cleanPath(line.slice(4)); continue; }
    if (line.startsWith('+++ ')) { file.newPath = cleanPath(line.slice(4)); continue; }
    if (line.startsWith('Binary files') || line.startsWith('GIT binary patch')) file.isBinary = true;
  }
  let rowCount = 0;
  let additions = 0;
  let deletions = 0;
  for (const entry of files) {
    entry.isNew = entry.oldPath === '/dev/null';
    entry.isDeleted = entry.newPath === '/dev/null';
    entry.displayPath = entry.isDeleted ? (entry.oldPath || '未知文件') : (entry.newPath || entry.oldPath || entry.header.replace(/^diff --git /, ''));
    rowCount += entry.hunks.length ? 1 + entry.hunks.length : 2;
    for (const block of entry.hunks) rowCount += block.lines.length;
    additions += entry.additions;
    deletions += entry.deletions;
  }
  return { files, rowCount, additions, deletions };
}

export function countParsed(patch: string) {
  const parsed = parsePatch(patch);
  return { additions: parsed.additions, deletions: parsed.deletions, files: parsed.files.length };
}
