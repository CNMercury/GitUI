import { useEffect, useId, useState } from 'react';
import { CheckCircle2, CircleAlert, LoaderCircle, RefreshCw, TriangleAlert } from 'lucide-react';
import { ApiError } from '../api';
import { useApp } from '../context/AppContext';
import { applyConflictBlocks, getConflictWorkbench, type ConflictBlock, type ConflictChoice, type ConflictKind, type ConflictWorkbenchData, type ConflictVersion } from '../lib/patchOps';
import { basename, cn } from '../lib/format';

interface ConflictWorkbenchProps {
  repoPath: string;
  file: string;
  refreshKey: number;
  onResolveWhole: (side: 'ours' | 'theirs', kind?: ConflictKind) => void;
}

const KIND_LABELS: Record<ConflictKind, string> = {
  'both-modified': '双方修改',
  'both-added': '双方新增',
  'modify-delete': '当前分支修改 · 传入版本删除',
  'delete-modify': '当前分支删除 · 传入版本修改',
  'added-by-us': '当前分支新增',
  'added-by-them': '传入版本新增',
  'both-deleted': '双方删除',
  unknown: '冲突',
};

function formatBytes(size: number): string {
  if (size < 1024) return size + ' B';
  if (size < 1024 * 1024) return (size / 1024).toFixed(size < 10240 ? 1 : 0) + ' KB';
  return (size / (1024 * 1024)).toFixed(1) + ' MB';
}

function missingMessage(role: 'base' | 'ours' | 'theirs', kind: ConflictKind): string {
  if (role === 'base') return kind === 'both-added' ? '无共同祖先：双方各自新增了同名文件。' : '没有共同祖先版本。';
  if (role === 'ours') return kind === 'delete-modify' || kind === 'both-deleted' ? '当前分支 (ours) 已删除此文件。' : '当前分支没有这个版本。';
  return kind === 'modify-delete' || kind === 'both-deleted' ? '传入版本 (theirs) 已删除此文件。' : '传入版本没有这个版本。';
}

function ConflictVersionPane({ role, version, kind }: { role: 'base' | 'ours' | 'theirs'; version: ConflictVersion; kind: ConflictKind }) {
  const titles = { base: '共同祖先', ours: '当前分支', theirs: '传入版本' };
  const roleLabel = role === 'base' ? 'BASE' : role === 'ours' ? 'OURS' : 'THEIRS';
  const text = version.exists && version.text !== null ? version.text : '';
  const lines = text.length ? text.replace(/\n$/, '').split('\n') : [];
  const shown = lines.slice(0, 400);
  return (
    <section className={cn('diff-file', 'conflict-pane', 'conflict-pane--' + role)} aria-label={roleLabel + ' · ' + titles[role] + ' 预览'}>
      <header className="conflict-pane__head">
        <span className="conflict-pane__eyebrow">{roleLabel}</span>
        <strong>{titles[role]}</strong>
        <small>{version.exists ? (version.mode || '') + (version.mode ? ' · ' : '') + formatBytes(version.size) : '不存在'}</small>
      </header>
      {!version.exists ? (
        <div className="conflict-pane__absent">{missingMessage(role, kind)}</div>
      ) : version.binary ? (
        <div className="conflict-pane__absent">二进制内容，无法以文本预览。请采用整侧版本或手动处理。</div>
      ) : version.truncated || version.text === null ? (
        <div className="conflict-pane__absent">内容超过 1 MB，无法在此完整预览。</div>
      ) : (
        <div className="conflict-pane__scroll">
          <pre className="conflict-pane__code" tabIndex={0} aria-label={roleLabel + ' 文件内容'}>{shown.length ? shown.join('\n') : '（空文件）'}{lines.length > shown.length ? '\n\n… 仅预览前 400 行' : ''}</pre>
        </div>
      )}
    </section>
  );
}

function ViewBlockCode({ lines, empty }: { lines: string[]; empty: string }) {
  if (lines.length === 0) return <div className="conflict-block__missing">{empty}</div>;
  return <pre className="conflict-block__code" tabIndex={0}>{lines.join('\n')}</pre>;
}

function ConflictBlockCard({ block, choice, disabled, groupName, onChoose }: {
  block: ConflictBlock;
  choice: ConflictChoice | null;
  disabled: boolean;
  groupName: string;
  onChoose: (choice: ConflictChoice) => void;
}) {
  const number = block.index + 1;
  return (
    <fieldset className={cn('conflict-block', choice && 'has-choice')} aria-label={'冲突块 ' + number}>
      <legend className="conflict-block__legend">
        <strong>冲突块 {number}</strong>
        <small>工作区第 {block.startLine}–{block.endLine} 行</small>
      </legend>
      <div className="conflict-block__grid">
        <div className="conflict-block__side conflict-block__side--base">
          <div className="conflict-block__side-head">
            <span className="conflict-block__role">BASE</span>
            <span className="conflict-block__label">共同祖先</span>
          </div>
          {block.base === null
            ? <div className="conflict-block__missing">此块未内嵌 base 段。完整共同祖先见上方 BASE 预览。</div>
            : <ViewBlockCode lines={block.base} empty="（base 段为空）" />}
        </div>
        <div className={cn('conflict-block__side conflict-block__side--ours', choice === 'ours' && 'is-chosen')}>
          <label className="conflict-block__side-head conflict-block__choice">
            <input type="radio" name={groupName} value="ours" checked={choice === 'ours'} disabled={disabled} onChange={() => onChoose('ours')} />
            <span className="conflict-block__role">OURS</span>
            <span className="conflict-block__label">采用当前分支</span>
          </label>
          <ViewBlockCode lines={block.ours} empty="（这一侧没有内容）" />
        </div>
        <div className={cn('conflict-block__side conflict-block__side--theirs', choice === 'theirs' && 'is-chosen')}>
          <label className="conflict-block__side-head conflict-block__choice">
            <input type="radio" name={groupName} value="theirs" checked={choice === 'theirs'} disabled={disabled} onChange={() => onChoose('theirs')} />
            <span className="conflict-block__role">THEIRS</span>
            <span className="conflict-block__label">采用传入版本</span>
          </label>
          <ViewBlockCode lines={block.theirs} empty="（这一侧没有内容）" />
        </div>
      </div>
      <label className={cn('conflict-block__both', choice === 'both' && 'is-chosen')}>
        <input type="radio" name={groupName} value="both" checked={choice === 'both'} disabled={disabled} onChange={() => onChoose('both')} />
        <span><strong>两者都保留</strong><small>先放入 ours 内容，再放入 theirs 内容</small></span>
      </label>
    </fieldset>
  );
}

export function ConflictWorkbench({ repoPath, file, refreshKey, onResolveWhole }: ConflictWorkbenchProps) {
  const { refresh, toast } = useApp();
  const idPrefix = useId();
  const [data, setData] = useState<ConflictWorkbenchData | null>(null);
  const [choices, setChoices] = useState<Array<ConflictChoice | null>>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    getConflictWorkbench(repoPath, file)
      .then((result) => {
        if (!alive) return;
        setData(result);
        setChoices(result.blocks.map(() => null));
        setLoading(false);
      })
      .catch((caught) => {
        if (!alive) return;
        setData(null);
        setError(caught instanceof Error ? caught.message : '读取冲突工作台失败');
        setLoading(false);
      });
    return () => { alive = false; };
  }, [repoPath, file, refreshKey, tick]);

  if (loading && !data) {
    return <div className="diff-loading conflict-workbench__loading"><LoaderCircle size={21} className="spin" /><span>正在读取三方版本与冲突块…</span></div>;
  }
  if (error && !data) {
    return (
      <div className="conflict-workbench">
        <div className="state-block state-block--error"><CircleAlert size={24} /><strong>无法读取冲突工作台</strong><span>{error}</span><button type="button" className="btn btn--secondary btn--small" onClick={() => setTick((value) => value + 1)}>重试</button></div>
      </div>
    );
  }
  if (!data) return null;

  const blockCount = data.blocks.length;
  const totalBlockCount = typeof data.blockCount === 'number' ? data.blockCount : blockCount;
  const chosenCount = choices.filter(Boolean).length;
  const allChosen = blockCount > 0 && chosenCount === blockCount;
  const hasResidual = data.residualMarkers.length > 0;
  const canApply = allChosen && !hasResidual && !busy && !data.working.truncated;
  const residualLines = data.residualMarkers.map((marker) => marker.line).join('、');

  function choose(index: number, choice: ConflictChoice) {
    setChoices((current) => current.map((value, at) => at === index ? choice : value));
  }
  function chooseAll(choice: ConflictChoice) {
    setChoices(data!.blocks.map(() => choice));
  }
  function clearChoices() { setChoices(data!.blocks.map(() => null)); }
  async function reload() { setTick((value) => value + 1); try { await refresh(); } catch { /* refresh reports its own toast */ } }
  async function applyBlocks() {
    const currentData = data;
    if (!canApply || !currentData) return;
    setBusy(true);
    try {
      const result = await applyConflictBlocks(repoPath, { file, digest: currentData.digest, choices: choices as ConflictChoice[] });
      toast('已按 ' + result.blocks + ' 个冲突块解决并暂存 ' + basename(file), 'success');
      await refresh();
      setTick((value) => value + 1);
    } catch (caught) {
      toast(caught instanceof Error ? caught.message : '按块解决冲突失败', 'error');
      if (caught instanceof ApiError && ['CONFLICT_STALE', 'INCOMPLETE_CONFLICT_CHOICES', 'RESIDUAL_CONFLICT_MARKERS', 'NO_CONFLICT_BLOCKS'].includes(caught.code)) {
        setTick((value) => value + 1);
      }
    } finally { setBusy(false); }
  }

  const genericDecision = blockCount === 0;
  const decision = data.kind === 'modify-delete'
    ? { text: '当前分支修改了此文件，传入版本删除了它。请选择要保留的结果。', ours: '保留当前分支的修改（ours）', theirs: '接受传入版本的删除（theirs）', theirsDanger: true }
    : data.kind === 'delete-modify'
      ? { text: '当前分支删除了此文件，传入版本修改了它。请选择要保留的结果。', ours: '接受当前分支的删除（ours）', theirs: '保留传入版本的修改（theirs）', theirsDanger: false }
      : data.kind === 'both-deleted'
        ? { text: '双方都删除了这个文件。', ours: '确认删除（ours）', theirs: '采用传入版本（theirs）', theirsDanger: false }
        : { text: data.working.encodingInvalid
          ? '该冲突文件不是有效的 UTF-8 文本，无法安全按文本块匹配或重写。请采用整侧版本，或手动处理后重试。'
          : data.working.truncated
            ? '冲突文件超过 1 MB，无法在此逐块预览。请采用整侧版本，或手动处理后重新读取。'
            : data.working.binary
              ? '这是一个二进制冲突，无法按文本块选择。请采用整侧版本。'
              : '当前文件没有可解析的文本冲突块。请采用整侧版本，或手动编辑后重新读取。', ours: '采用当前分支版本（ours）', theirs: '采用传入版本（theirs）', theirsDanger: false };

  return (
    <div className="conflict-workbench">
      {error ? <div className="inline-warning changes-stale-warning" role="alert"><CircleAlert size={16} /><span>刷新冲突工作台失败，显示的是上次结果。{error}</span><button type="button" className="btn btn--secondary btn--tiny" onClick={() => setTick((value) => value + 1)}>重新读取</button></div> : null}
      <div className="conflict-workbench__summary">
        <span className="conflict-kind-badge">{KIND_LABELS[data.kind] || data.code}</span>
        <span>{totalBlockCount > 0 ? '共 ' + totalBlockCount + ' 个冲突块' : '文件级冲突'}</span>
        <span className="conflict-workbench__marker-count">冲突标记 {data.markerCount} 行</span>
        <button type="button" className="btn btn--ghost btn--tiny conflict-refresh" onClick={() => { void reload(); }} disabled={loading || busy}><RefreshCw size={13} className={loading ? 'spin' : ''} />重新读取</button>
      </div>

      {data.working.truncated ? <div className="inline-warning" role="alert"><TriangleAlert size={16} /><span>冲突文件超过 1 MB，无法在此按块预览。请使用整侧版本或手动处理。</span></div> : null}
      {data.working.encodingInvalid ? <div className="inline-warning" role="alert"><TriangleAlert size={16} /><span>冲突文件不是有效的 UTF-8 文本，无法在此按块预览或重写。请使用整侧版本或手动处理。</span></div> : null}

      <section className="conflict-versions-section" aria-label="base、ours、theirs 三方预览">
        <div className="conflict-section-head">
          <div><span className="section-label">THREE-WAY PREVIEW</span><h3>三方预览</h3></div>
          <span className="conflict-section-head__hint">同一位置并排对照共同祖先、当前分支与传入版本</span>
        </div>
        <div className="conflict-versions">
          <ConflictVersionPane role="base" version={data.base} kind={data.kind} />
          <ConflictVersionPane role="ours" version={data.ours} kind={data.kind} />
          <ConflictVersionPane role="theirs" version={data.theirs} kind={data.kind} />
        </div>
        {data.operation === 'rebase' ? <p className="conflict-operation-note">当前处于变基：ours 指正在变基到的分支，theirs 指被重放的提交。</p> : null}
      </section>

      {hasResidual ? (
        <div className="conflict-marker-warning" role="alert">
          <TriangleAlert size={17} aria-hidden="true" />
          <div><strong>检测到 {data.residualMarkers.length} 处残留冲突标记（第 {residualLines} 行）</strong>
            <p>文件里仍有无法归入冲突块的标记。请手动修正，或采用整侧版本后再标记已解决。残留标记存在时不会自动暂存。</p></div>
        </div>
      ) : totalBlockCount > 0 ? (
        <div className="conflict-marker-warning conflict-marker-warning--pending" role="status">
          <TriangleAlert size={17} aria-hidden="true" />
          <div><strong>工作区仍有 {totalBlockCount} 个冲突块未解决</strong>
            <p>文件目前包含 {data.markerCount} 行冲突标记。请在每个块中选择，再点击「应用并标记已解决」。</p></div>
        </div>
      ) : null}

      {blockCount > 0 ? (
        <section className="conflict-blocks-section" aria-label="按冲突块选择">
          <div className="conflict-section-head conflict-section-head--blocks">
            <div><span className="section-label">RESOLVE BY BLOCK</span><h3>按冲突块选择</h3></div>
            <div className="conflict-blocks-bulk">
              <button type="button" className="btn btn--ghost btn--tiny" onClick={() => chooseAll('ours')} disabled={busy}>全部采用 ours</button>
              <button type="button" className="btn btn--ghost btn--tiny" onClick={() => chooseAll('theirs')} disabled={busy}>全部采用 theirs</button>
              <button type="button" className="btn btn--ghost btn--tiny" onClick={clearChoices} disabled={busy || chosenCount === 0}>清空选择</button>
            </div>
          </div>
          <p className="conflict-blocks-hint">每个冲突块可独立选择。选择「两者都保留」时，会先放入 ours 内容，再放入 theirs 内容。</p>
          <div className="conflict-block-list">
            {data.blocks.map((block) => (
              <ConflictBlockCard
                key={block.index}
                block={block}
                choice={choices[block.index] ?? null}
                disabled={busy}
                groupName={idPrefix + '-conflict-' + block.index}
                onChoose={(choice) => choose(block.index, choice)}
              />
            ))}
          </div>
          <div className="conflict-apply-bar">
            <div className="conflict-apply-bar__status" role="status">
              <strong>已选择 {chosenCount} / {blockCount} 个冲突块</strong>
              <small>{hasResidual ? '请先处理残留冲突标记。' : allChosen ? '选择完毕后，将写入文件并自动暂存为已解决。' : '仍有 ' + (blockCount - chosenCount) + ' 个冲突块没有选择。'}</small>
            </div>
            <button type="button" className="btn btn--primary btn--small conflict-apply-btn" onClick={() => { void applyBlocks(); }} disabled={!canApply}>
              {busy ? <LoaderCircle size={15} className="spin" /> : <CheckCircle2 size={15} />}
              {busy ? '正在应用…' : '应用并标记已解决'}
            </button>
          </div>
        </section>
      ) : (
        <section className="conflict-decision" aria-label="文件级冲突决策">
          <div className="conflict-section-head">
            <div><span className="section-label">FILE-LEVEL DECISION</span><h3>{data.kind === 'modify-delete' || data.kind === 'delete-modify' ? '文件级决策' : '采用整侧版本'}</h3></div>
          </div>
          <p className="conflict-decision__text">{decision.text}</p>
          <div className="conflict-decision__actions">
            <button type="button" className="btn btn--secondary btn--small conflict-decision-action" onClick={() => onResolveWhole('ours', data.kind)} disabled={busy}>{decision.ours}</button>
            <button type="button" className={cn('btn', 'btn--secondary', 'btn--small', 'conflict-decision-action', decision.theirsDanger && 'conflict-decision-action--danger')} onClick={() => onResolveWhole('theirs', data.kind)} disabled={busy}>{decision.theirs}</button>
          </div>
          <p className="conflict-decision__note">采用整侧版本会替换或删除工作区内容并自动暂存为已解决；如有需要，请先确认另一侧内容。</p>
        </section>
      )}
      {genericDecision && data.residualMarkers.length > 0 ? <p className="conflict-decision__note">也可以修正文件后点击右上角「重新读取」，残留标记清零后再标记已解决。</p> : null}
    </div>
  );
}
