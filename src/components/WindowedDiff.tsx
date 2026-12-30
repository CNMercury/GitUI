import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronDown, ChevronUp, Copy, Search } from 'lucide-react';
import type { DiffFile, DiffHunk, DiffLine, ParsedPatch } from '../lib/diff';
import { copyText } from '../lib/hooks';
import { useDiffWindow } from '../lib/useDiffWindow';
import { BinaryNotice, DiffLineRow, FileHeader, HunkHeader, type DiffViewSelection } from './DiffRows';

type Row =
  | { kind: 'file' | 'binary'; file: DiffFile }
  | { kind: 'hunk'; file: DiffFile; hunk: DiffHunk; hunkIndex: number }
  | { kind: 'line'; file: DiffFile; line: DiffLine; hunkIndex: number; lineIndex: number };

function indexPatch(parsed: ParsedPatch, hideHeader?: boolean) {
  const rows: Row[] = [];
  const changes: number[] = [];
  const selectable: number[] = [];
  let lines = 0;
  let widthSample = '';
  let columns = 0;
  for (const file of parsed.files) {
    if (!hideHeader || parsed.files.length > 1) rows.push({ kind: 'file', file });
    if (!file.hunks.length) rows.push({ kind: 'binary', file });
    file.hunks.forEach((hunk, hunkIndex) => {
      rows.push({ kind: 'hunk', file, hunk, hunkIndex });
      let previousChange = false;
      hunk.lines.forEach((line, lineIndex) => {
        const change = line.kind === 'add' || line.kind === 'del';
        if (change && !previousChange) changes.push(rows.length);
        if (change) selectable.push(rows.length);
        previousChange = change;
        rows.push({ kind: 'line', file, line, hunkIndex, lineIndex });
        // A wide line can be outside the mounted rows. Pick a sample by
        // approximate columns, then let the browser measure it in the real font.
        if (line.kind !== 'meta' && line.text.length * 2 > columns) {
          const width = line.text.replace(/[\t\u2e80-\u9fff\uac00-\ud7af\uff01-\uff60]/g, '  ').length;
          if (width > columns) { columns = width; widthSample = line.text; }
        }
        lines++;
      });
    });
  }
  const estimates = Float64Array.from(rows, (row) => row.kind === 'line' ? 27 : 38);
  return { rows, changes, selectable, lines, estimates, widthSample };
}

function rowText(row: Row) {
  return row.kind === 'line' ? row.line.text : row.kind === 'hunk' ? row.hunk.header : row.file.displayPath;
}

export function WindowedDiff({ className, parsed, patch, selection, hideFileHeader, truncated, wrapped }: {
  className: string;
  parsed: ParsedPatch;
  patch: string;
  selection?: DiffViewSelection;
  hideFileHeader?: boolean;
  truncated: boolean;
  wrapped: boolean;
}) {
  const { rows, changes, selectable, lines, estimates, widthSample } = useMemo(() => indexPatch(parsed, hideFileHeader), [parsed, hideFileHeader]);
  const [raw, setRaw] = useState(false);
  const [query, setQuery] = useState('');
  const [match, setMatch] = useState<{ index: number } | null>(null);
  const cursor = match?.index ?? -1;
  const [copyStatus, setCopyStatus] = useState('');
  const search = useRef<HTMLInputElement>(null);
  const focusRow = useRef<number | null>(null);
  const { viewport, first, from, to, padding, go, firstVisible } = useDiffWindow(estimates, wrapped, raw);
  const hits = useMemo(() => {
    if (!query) return changes;
    const needle = query.toLowerCase();
    const found: number[] = [];
    rows.forEach((row, index) => {
      if (row.kind !== 'binary' && rowText(row).toLowerCase().includes(needle)) found.push(index);
    });
    return found;
  }, [query, rows, changes]);

  useLayoutEffect(() => {
    setMatch(null);
    setQuery('');
    setRaw(false);
    setCopyStatus('');
    focusRow.current = null;
  }, [parsed]);

  useLayoutEffect(() => {
    if (focusRow.current === null || !viewport.current) return;
    const input = viewport.current.querySelector<HTMLInputElement>('[data-diff-row="' + focusRow.current + '"] .diff-select-cell input');
    if (input) {
      input.focus({ preventScroll: true });
      focusRow.current = null;
    }
  });

  // The row can be much wider or taller than the viewport. Wait for its
  // measured position before revealing the actual text, not just the row.
  useLayoutEffect(() => {
    if (!match || !query) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        viewport.current?.querySelector('mark')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [match, query, viewport]);

  function jump(step: number) {
    if (!hits.length) return;
    const next = cursor < 0 ? (step > 0 ? 0 : hits.length - 1) : (cursor + step + hits.length) % hits.length;
    setMatch({ index: next });
    go(hits[next]);
  }

  function onKey(event: KeyboardEvent<HTMLDivElement>) {
    if (raw) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      search.current?.focus();
      search.current?.select();
      return;
    }
    if (!selection || selection.disabled || !selectable.length) return;
    const target = event.target as HTMLElement;
    if (target !== viewport.current && !target.closest('.diff-select-cell')) return;
    const row = target.closest<HTMLElement>('[data-diff-row]');
    const current = row ? Number(row.dataset.diffRow) : firstVisible() - 1;
    let index: number | undefined;
    if (event.key === 'Home') index = selectable[0];
    else if (event.key === 'End') index = selectable[selectable.length - 1];
    else if (event.key === 'ArrowDown') index = selectable.find((i) => i > current);
    else if (event.key === 'ArrowUp') {
      for (let i = selectable.length - 1; i >= 0; i--) {
        if (selectable[i] < current) { index = selectable[i]; break; }
      }
    } else return;
    if (index == null) return;
    event.preventDefault();
    focusRow.current = index;
    go(index);
    const input = viewport.current?.querySelector<HTMLInputElement>('[data-diff-row="' + index + '"] .diff-select-cell input');
    if (input) { input.focus({ preventScroll: true }); focusRow.current = null; }
  }

  function renderRow(row: Row, term?: string) {
    if (row.kind === 'line') return <DiffLineRow query={term} line={row.line} hunkIndex={row.hunkIndex} lineIndex={row.lineIndex} selection={selection} />;
    if (row.kind === 'hunk') return <HunkHeader query={term} hunk={row.hunk} hunkIndex={row.hunkIndex} selection={selection} />;
    return row.kind === 'file' ? <FileHeader query={term} file={row.file} /> : <BinaryNotice file={row.file} />;
  }

  const currentFile = !raw && parsed.files.length > 1 ? rows[first]?.file.displayPath : null;
  const label = query ? '匹配行' : '修改';
  return (
    <div className={className + ' diff-window'} data-diff-lines={lines} onKeyDown={onKey}>
      <div className="diff-window__tools">
        {!raw && <>
          <label className="diff-window__search">
            <Search size={14} aria-hidden="true" />
            <input type="search" ref={search} placeholder="查找全部行" aria-label="在已载入的差异中查找"
              value={query} onChange={(event) => { setQuery(event.target.value); setMatch(null); }}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  jump(event.shiftKey ? -1 : 1);
                }
              }} />
          </label>
          <span className="diff-window__count" role="status">{query && !hits.length ? '无匹配' : (cursor < 0 ? hits.length + ' 处' : (cursor + 1) + '/' + hits.length)}</span>
          <button type="button" disabled={!hits.length} aria-label={'上一处' + label} title={'上一处' + label} onClick={() => jump(-1)}><ChevronUp size={16} /></button>
          <button type="button" disabled={!hits.length} aria-label={'下一处' + label} title={'下一处' + label} onClick={() => jump(1)}><ChevronDown size={16} /></button>
        </>}
        <button type="button" className="diff-window__mode" aria-pressed={raw} onClick={() => setRaw(!raw)}>{raw ? '返回行视图' : '原文'}</button>
        <button type="button" title={truncated ? '复制已加载部分' : '复制完整补丁'} aria-label={truncated ? '复制已加载部分' : '复制完整补丁'}
          onClick={async () => setCopyStatus(await copyText(patch) ? (truncated ? '已复制片段' : '已复制补丁') : '复制失败，请在原文中复制')}>
          <Copy size={14} aria-hidden="true" />
        </button>
      </div>
      <div className="diff-window__hint">
        <span>{lines.toLocaleString('zh-CN')} 行 · {raw ? '只读原文，可用浏览器查找' : '按需显示，浏览器仅能查找已显示行'}</span>
        <span role="status">{copyStatus}</span>
      </div>
      {currentFile && <div className="diff-window__file" title={currentFile}>{currentFile}</div>}
      {truncated && <div className="diff-truncated">仅载入部分差异，查找和复制限于此片段。</div>}
      {raw ? <pre tabIndex={0} className="diff-window__raw" aria-label="差异原文">{patch}</pre> : (
        <div className="diff-scroll diff-window__viewport" tabIndex={0} ref={viewport} role="region"
          aria-label={selection ? '大差异，方向键移动到改动行，空格选择，Home 和 End 跳至首尾' : '大差异，使用上方查找定位全部已载入行'}>
          <div className="diff-code" role="list" style={padding}>
            {rows.slice(from, to).map((row, offset) => {
              const index = from + offset;
              return <div key={index} data-diff-row={index} role="listitem" aria-posinset={index + 1} aria-setsize={rows.length}
                className={index === hits[cursor] ? 'diff-window__hit' : undefined}>{renderRow(row, index === hits[cursor] ? query : undefined)}</div>;
            })}
            {!wrapped && widthSample && (
              <div className="diff-line diff-window__measure" aria-hidden="true">
                <span className="diff-text">{widthSample}</span>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
