import { useEffect, useState, type ComponentType } from 'react';
import { hasMemoryDraft } from '../lib/commitDraft';
import { useApp } from '../context/AppContext';
import { ModalShell } from './Modal';

function ResourceError({ name, retry, onClose }: { name: string; retry: () => void; onClose?: () => void }) {
  const { navigate } = useApp();
  const memoryOnly = hasMemoryDraft();
  const content = (
    <div role="alert" className="state-block state-block--error resource-error">
      <strong>无法加载{name}</strong>
      <span>本机服务可能已更新或暂时断开。请确认服务仍在运行，然后重试。</span>
      <span>{memoryOnly ? '有提交草稿仅保存在内存里。请先回到变更页复制内容，刷新会清除这些草稿。'
        : '重新加载前请先保存其他未提交的输入。普通提交草稿可在当前标签页中恢复。'}</span>
      <button type="button" className="btn btn--primary btn--small" onClick={retry}>重试加载</button>
      {onClose ? <button type="button" className="text-link" onClick={onClose}>关闭并返回</button>
        : <button type="button" className="text-link" onClick={() => navigate(memoryOnly ? 'changes' : 'timeline')}>{memoryOnly ? '返回变更页' : '返回时间线'}</button>}
      {!memoryOnly && <button type="button" className="text-link" onClick={() => window.location.reload()}>重新加载界面</button>}
    </div>
  );
  return onClose ? <ModalShell title="功能暂不可用" onClose={onClose} size="sm">{content}</ModalShell> : content;
}

// Only import failures get this recovery path. Keep the successful module
// between visits, but never keep a rejected request or retry a write action.
export function deferredView<P extends object>(name: string, load: () => Promise<ComponentType<P>>, close?: (props: P) => () => void) {
  let loaded: ComponentType<P> | undefined;
  let pending: Promise<ComponentType<P>> | undefined;
  function read() {
    pending ??= load().then((component) => {
      loaded = component;
      return component;
    }).finally(() => { pending = undefined; });
    return pending;
  }

  return function Deferred(props: P) {
    const [View, setView] = useState(() => loaded);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
      if (View) return;
      let active = true;
      read().then(
        (component) => { if (active) setView(() => component); },
        () => { if (active) setFailed(true); },
      );
      return () => { active = false; };
    }, [View, attempt]);

    if (View) return <View {...props} />;
    const dismiss = close?.(props);
    if (failed) return <ResourceError name={name} onClose={dismiss}
      retry={() => { setFailed(false); setAttempt((value) => value + 1); }} />;
    return dismiss ? <ModalShell title={'正在加载' + name} onClose={dismiss} size="sm">
      <div role="status">正在读取本机资源…</div>
    </ModalShell> : <div className="state-block" role="status">正在加载{name}…</div>;
  };
}
