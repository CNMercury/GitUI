import { useMemo } from 'react';
import { parsePatch } from '../lib/diff';
import { cn } from '../lib/format';
import { BinaryNotice, DiffLineRow, FileHeader, HunkHeader, type DiffViewSelection } from './DiffRows';
import { WindowedDiff } from './WindowedDiff';

export { diffLineKey, type DiffViewSelection, type HunkQuickAction } from './DiffRows';

export function DiffView({ patch, parsedPatch, hideFileHeader, truncated = false, emptyMessage = '没有可显示的差异。', compact = false, selection, wrapped = false }: {
  patch: string;
  parsedPatch?: ReturnType<typeof parsePatch>;
  hideFileHeader?: boolean;
  truncated?: boolean;
  emptyMessage?: string;
  compact?: boolean;
  selection?: DiffViewSelection;
  wrapped?: boolean;
}) {
  const parsed = useMemo(() => parsedPatch ?? parsePatch(patch), [patch, parsedPatch]);
  if (!patch || parsed.files.length === 0) {
    return <div className="diff-empty">{emptyMessage}</div>;
  }
  const classes = cn('diff-view', compact && 'diff-view--compact', selection && 'diff-view--selectable');
  if (parsed.rowCount > 500 && typeof ResizeObserver !== 'undefined') {
    return <WindowedDiff className={classes} parsed={parsed} patch={patch} selection={selection}
      hideFileHeader={hideFileHeader} truncated={truncated} wrapped={wrapped} />;
  }
  return (
    <div className={classes}>
      {parsed.files.map((file, fileIndex) => (
        <section className="diff-file" key={file.displayPath + '-' + fileIndex} aria-label={'差异：' + file.displayPath}>
          {(!hideFileHeader || parsed.files.length > 1) && <FileHeader file={file} />}
          {file.hunks.length > 0 ? (
            <div className="diff-scroll">
              <div className="diff-code">
                {file.hunks.map((hunk, hunkIndex) => (
                  <div key={hunkIndex} className="diff-hunk">
                    <HunkHeader hunk={hunk} hunkIndex={hunkIndex} selection={fileIndex === 0 ? selection : undefined} />
                    <div className="diff-hunk__lines">
                      {hunk.lines.map((line, lineIndex) => <DiffLineRow key={lineIndex} line={line}
                        hunkIndex={hunkIndex} lineIndex={lineIndex} selection={fileIndex === 0 ? selection : undefined} />)}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : <BinaryNotice file={file} />}
        </section>
      ))}
      {truncated ? <div className="diff-truncated">差异内容较大，仅显示前一部分。</div> : null}
    </div>
  );
}
