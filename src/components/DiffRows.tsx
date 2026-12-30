import { Binary, FileCode2, FileMinus2, FilePlus2, PencilLine } from 'lucide-react';
import type { DiffFile, DiffHunk, DiffLine } from '../lib/diff';
import { cn } from '../lib/format';

export type HunkQuickAction = 'primary' | 'danger';
export interface DiffViewSelection {
  selected: ReadonlySet<string>;
  disabled?: boolean;
  primaryLabel: string;
  dangerLabel?: string;
  onToggleLine: (hunkIndex: number, lineIndex: number) => void;
  onToggleHunk: (hunkIndex: number) => void;
  onApplyHunk: (hunkIndex: number, action: HunkQuickAction) => void;
}

export function diffLineKey(hunkIndex: number, lineIndex: number): string {
  return hunkIndex + ':' + lineIndex;
}

function FileIcon({ file }: { file: DiffFile }) {
  if (file.isBinary) return <Binary size={15} aria-hidden="true" />;
  if (file.isNew) return <FilePlus2 size={15} aria-hidden="true" />;
  if (file.isDeleted) return <FileMinus2 size={15} aria-hidden="true" />;
  if (file.oldPath && file.newPath && file.oldPath !== file.newPath) return <PencilLine size={15} aria-hidden="true" />;
  return <FileCode2 size={15} aria-hidden="true" />;
}

function fileLabel(file: DiffFile): string | null {
  if (file.isNew) return '新增';
  if (file.isDeleted) return '删除';
  if (file.oldPath && file.newPath && file.oldPath !== file.newPath) return '重命名';
  return null;
}

// Mark the first occurrence on the active matching line. Git line indexes
// and copied raw text are independent of this display-only annotation.
function markMatch(text: string, query?: string) {
  if (!query) return text;
  const start = text.toLowerCase().indexOf(query.toLowerCase());
  if (start < 0) return text;
  const end = start + query.length;
  return <>{text.slice(0, start)}<mark>{text.slice(start, end)}</mark>{text.slice(end)}</>;
}

export function DiffLineRow({ line, hunkIndex, lineIndex, selection, query }: { query?: string; line: DiffLine; hunkIndex: number; lineIndex: number; selection?: DiffViewSelection }) {
  if (line.kind === 'meta') {
    return <div className="diff-line diff-line--meta"><span>{markMatch(line.text, query)}</span></div>;
  }
  const sign = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' ';
  const selectable = Boolean(selection) && (line.kind === 'add' || line.kind === 'del');
  const checked = selectable && selection!.selected.has(diffLineKey(hunkIndex, lineIndex));
  const ariaLabel = line.kind === 'add'
    ? '选择第 ' + (line.newNo ?? '?') + ' 行新增：' + line.text.slice(0, 80)
    : '选择第 ' + (line.oldNo ?? '?') + ' 行删除：' + line.text.slice(0, 80);
  return (
    <div className={cn('diff-line', 'diff-line--' + line.kind, selectable && 'diff-line--selectable', checked && 'is-selected')}>
      {selection ? (
        selectable ? (
          <label className="diff-select-cell" title={checked ? '取消选择此行' : '选择此行'}>
            <input
              type="checkbox"
              checked={checked}
              disabled={selection.disabled}
              onChange={() => selection.onToggleLine(hunkIndex, lineIndex)}
              aria-label={ariaLabel}
            />
          </label>
        ) : <span className="diff-select-cell diff-select-cell--empty" aria-hidden="true" />
      ) : null}
      <span className="diff-no" aria-hidden="true">{line.oldNo ?? ''}</span>
      <span className="diff-no" aria-hidden="true">{line.newNo ?? ''}</span>
      <span className="diff-sign" aria-hidden="true">{sign}</span>
      <span className="diff-text">{line.kind === 'add' ? <span className="sr-only">新增行：</span> : line.kind === 'del' ? <span className="sr-only">删除行：</span> : null}{markMatch(line.text, query) || '\u00a0'}</span>
    </div>
  );
}

export function HunkHeader({ hunk, hunkIndex, selection, query }: { query?: string; hunk: DiffHunk; hunkIndex: number; selection?: DiffViewSelection }) {
  const { changeIndexes } = hunk;
  const selectedCount = selection?.selected.size ? changeIndexes.filter((index) => selection.selected.has(diffLineKey(hunkIndex, index))).length : 0;
  const allSelected = changeIndexes.length > 0 && selectedCount === changeIndexes.length;
  const someSelected = selectedCount > 0 && !allSelected;
  const hunkNumber = hunkIndex + 1;
  return (
    selection && changeIndexes.length > 0 ? (
      <div className="diff-hunk__header diff-hunk__header--selectable">
        <span className="diff-hunk__range">{markMatch(hunk.header, query)}</span>
        <span className="diff-hunk__tools">
          <label className="diff-hunk__select">
            <input
              type="checkbox"
              checked={allSelected}
              disabled={selection.disabled}
              ref={(node) => { if (node) node.indeterminate = someSelected; }}
              onChange={() => selection.onToggleHunk(hunkIndex)}
              aria-label={'整块，选择第 ' + hunkNumber + ' 块的全部 ' + changeIndexes.length + ' 处改动'}
            />
            <span>整块</span>
          </label>
          <button type="button" className="diff-hunk__action" disabled={selection.disabled} onClick={() => selection.onApplyHunk(hunkIndex, 'primary')} aria-label={selection.primaryLabel + ' 第 ' + hunkNumber + ' 块'}>{selection.primaryLabel}</button>
          {selection.dangerLabel ? <button type="button" className="diff-hunk__action diff-hunk__action--danger" disabled={selection.disabled} onClick={() => selection.onApplyHunk(hunkIndex, 'danger')} aria-label={selection.dangerLabel + ' 第 ' + hunkNumber + ' 块'}>{selection.dangerLabel}</button> : null}
        </span>
      </div>
    ) : <div className="diff-hunk__header">{markMatch(hunk.header, query)}</div>
  );
}

export function FileHeader({ file, query }: { query?: string; file: DiffFile }) {
  const label = fileLabel(file);
  return (
    <header className="diff-file__header">
      <span className="diff-file__icon"><FileIcon file={file} /></span>
      <span className="diff-file__path" title={file.displayPath}>{markMatch(file.displayPath, query)}</span>
      {label ? <span className="diff-file__tag">{label}</span> : null}
      <span className="diff-file__stat">
        <span className="diff-stat-add">+{file.additions}</span>
        <span className="diff-stat-del">−{file.deletions}</span>
      </span>
    </header>
  );
}

export function BinaryNotice({ file }: { file: DiffFile }) {
  return <div className="diff-binary">{file.isBinary ? '二进制内容发生变化，无法以文本展示。' : '文件内容没有可显示的行级差异。'}</div>;
}
