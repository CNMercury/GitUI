import { useMemo } from 'react';
import { Binary, FileCode2, FileMinus2, FilePlus2, PencilLine } from 'lucide-react';
import { parsePatch, type DiffFile, type DiffHunk, type DiffLine } from '../lib/diff';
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

function DiffLineRow({ line, hunkIndex, lineIndex, selection }: { line: DiffLine; hunkIndex: number; lineIndex: number; selection?: DiffViewSelection }) {
  if (line.kind === 'meta') {
    return <div className="diff-line diff-line--meta"><span>{line.text}</span></div>;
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
      <span className="diff-text">{line.kind === 'add' ? <span className="sr-only">新增行：</span> : line.kind === 'del' ? <span className="sr-only">删除行：</span> : null}{line.text || '\u00a0'}</span>
    </div>
  );
}

function HunkBlock({ hunk, hunkIndex, selection }: { hunk: DiffHunk; hunkIndex: number; selection?: DiffViewSelection }) {
  const changeIndexes = useMemo(() => hunk.lines.flatMap((line, index) => line.kind === 'add' || line.kind === 'del' ? [index] : []), [hunk]);
  const selectedCount = selection ? changeIndexes.filter((index) => selection.selected.has(diffLineKey(hunkIndex, index))).length : 0;
  const allSelected = changeIndexes.length > 0 && selectedCount === changeIndexes.length;
  const someSelected = selectedCount > 0 && !allSelected;
  const hunkNumber = hunkIndex + 1;
  return (
    <div className={cn('diff-hunk', someSelected && 'diff-hunk--partial')}>
      {selection && changeIndexes.length > 0 ? (
        <div className="diff-hunk__header diff-hunk__header--selectable">
          <span className="diff-hunk__range">{hunk.header}</span>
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
      ) : <div className="diff-hunk__header">{hunk.header}</div>}
      <div className="diff-hunk__lines">
        {hunk.lines.map((line, index) => <DiffLineRow key={index} line={line} hunkIndex={hunkIndex} lineIndex={index} selection={selection} />)}
      </div>
    </div>
  );
}

export function DiffView({ patch, parsedPatch, hideFileHeader, truncated = false, emptyMessage = '没有可显示的差异。', compact = false, selection }: {
  patch: string;
  parsedPatch?: ReturnType<typeof parsePatch>;
  hideFileHeader?: boolean;
  truncated?: boolean;
  emptyMessage?: string;
  compact?: boolean;
  selection?: DiffViewSelection;
}) {
  const parsed = useMemo(() => parsedPatch ?? parsePatch(patch), [patch, parsedPatch]);
  if (!patch || parsed.files.length === 0) {
    return <div className="diff-empty">{emptyMessage}</div>;
  }
  return (
    <div className={cn('diff-view', compact && 'diff-view--compact', selection && 'diff-view--selectable')}>
      {parsed.files.map((file, fileIndex) => {
        const label = fileLabel(file);
        return (
          <section className="diff-file" key={file.displayPath + '-' + fileIndex} aria-label={'差异：' + file.displayPath}>
            {(!hideFileHeader || parsed.files.length > 1) && <header className="diff-file__header">
              <span className="diff-file__icon"><FileIcon file={file} /></span>
              <span className="diff-file__path" title={file.displayPath}>{file.displayPath}</span>
              {label ? <span className="diff-file__tag">{label}</span> : null}
              <span className="diff-file__stat">
                <span className="diff-stat-add">+{file.additions}</span>
                <span className="diff-stat-del">−{file.deletions}</span>
              </span>
            </header>}
            {file.hunks.length > 0 ? (
              <div className="diff-scroll">
                <div className="diff-code">
                  {file.hunks.map((hunk, hunkIndex) => <HunkBlock key={hunkIndex} hunk={hunk} hunkIndex={hunkIndex} selection={fileIndex === 0 ? selection : undefined} />)}
                </div>
              </div>
            ) : (
              <div className="diff-binary">{file.isBinary ? '二进制内容发生变化，无法以文本展示。' : '文件内容没有可显示的行级差异。'}</div>
            )}
          </section>
        );
      })}
      {truncated ? <div className="diff-truncated">差异内容较大，仅显示前一部分。</div> : null}
    </div>
  );
}
