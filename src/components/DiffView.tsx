import { useMemo } from 'react';
import { Binary, FileCode2, FileMinus2, FilePlus2, PencilLine } from 'lucide-react';
import { parsePatch, type DiffFile, type DiffHunk, type DiffLine } from '../lib/diff';
import { cn } from '../lib/format';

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

function DiffLineRow({ line }: { line: DiffLine }) {
  if (line.kind === 'meta') {
    return <div className="diff-line diff-line--meta"><span>{line.text}</span></div>;
  }
  const sign = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' ';
  return (
    <div className={cn('diff-line', 'diff-line--' + line.kind)}>
      <span className="diff-no" aria-hidden="true">{line.oldNo ?? ''}</span>
      <span className="diff-no" aria-hidden="true">{line.newNo ?? ''}</span>
      <span className="diff-sign" aria-hidden="true">{sign}</span>
      <span className="diff-text">{line.kind === 'add' ? <span className="sr-only">新增行：</span> : line.kind === 'del' ? <span className="sr-only">删除行：</span> : null}{line.text || '\u00a0'}</span>
    </div>
  );
}

function HunkBlock({ hunk }: { hunk: DiffHunk }) {
  return (
    <div className="diff-hunk">
      <div className="diff-hunk__header">{hunk.header}</div>
      <div className="diff-hunk__lines">
        {hunk.lines.map((line, index) => <DiffLineRow key={index} line={line} />)}
      </div>
    </div>
  );
}

export function DiffView({ patch, truncated = false, emptyMessage = '没有可显示的差异。', compact = false }: { patch: string; truncated?: boolean; emptyMessage?: string; compact?: boolean }) {
  const parsed = useMemo(() => parsePatch(patch), [patch]);
  if (!patch || parsed.files.length === 0) {
    return <div className="diff-empty">{emptyMessage}</div>;
  }
  return (
    <div className={cn('diff-view', compact && 'diff-view--compact')}>
      {parsed.files.map((file, fileIndex) => {
        const label = fileLabel(file);
        return (
          <section className="diff-file" key={file.displayPath + '-' + fileIndex} aria-label={'差异：' + file.displayPath}>
            <header className="diff-file__header">
              <span className="diff-file__icon"><FileIcon file={file} /></span>
              <span className="diff-file__path" title={file.displayPath}>{file.displayPath}</span>
              {label ? <span className="diff-file__tag">{label}</span> : null}
              <span className="diff-file__stat">
                <span className="diff-stat-add">+{file.additions}</span>
                <span className="diff-stat-del">−{file.deletions}</span>
              </span>
            </header>
            {file.hunks.length > 0 ? (
              <div className="diff-scroll">
                <div className="diff-code">
                  {file.hunks.map((hunk, hunkIndex) => <HunkBlock key={hunkIndex} hunk={hunk} />)}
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
