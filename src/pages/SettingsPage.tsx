import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { CircleAlert, CircleCheck, GitBranch, LoaderCircle, RotateCcw, Settings2, Type, UserRound, X } from 'lucide-react';
import { useApp } from '../context/AppContext';
import {
  DEFAULT_PREFERENCES, DENSITY_OPTIONS, FONT_SIZE_OPTIONS, isValidInitialBranch, readPreferences, writePreferences,
  type DensityPreference, type FontSizePreference, type UserPreferences,
} from '../lib/preferences';
import { saveGitIdentity, type GitIdentity } from '../lib/settingsApi';
import { cn } from '../lib/format';
import { useMediaQuery } from '../lib/hooks';
import '../styles/settings.css';

type Feedback = { tone: 'success' | 'error'; text: string };
type IdentityErrors = Partial<Record<'name' | 'email', string>>;

export function SettingsPage({ onClose }: { onClose?: () => void }) {
  const { repo, refresh, toast, themePreference } = useApp();
  const [draftTheme, setDraftTheme] = useState(themePreference);
  const stacked = useMediaQuery('(max-width: 860px)');
  const uid = useId().replace(/:/g, '');
  const nameId = uid + '-git-name', emailId = uid + '-git-email', branchId = uid + '-initial-branch';
  const fontHintId = uid + '-font-hint', densityHintId = uid + '-density-hint';
  const nameRef = useRef<HTMLInputElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);
  const branchRef = useRef<HTMLInputElement>(null);
  const [savedIdentity, setSavedIdentity] = useState<GitIdentity>(() => ({ name: repo.user.name || '', email: repo.user.email || '' }));
  const [identity, setIdentity] = useState<GitIdentity>(savedIdentity);
  const [identityErrors, setIdentityErrors] = useState<IdentityErrors>({});
  const [identityFeedback, setIdentityFeedback] = useState<Feedback | null>(null);
  const [savingIdentity, setSavingIdentity] = useState(false);
  const [savedPreferences, setSavedPreferences] = useState<UserPreferences>(() => readPreferences());
  const [draftPreferences, setDraftPreferences] = useState<UserPreferences>(savedPreferences);
  const [branchError, setBranchError] = useState<string | null>(null);
  const [preferencesFeedback, setPreferencesFeedback] = useState<Feedback | null>(null);
  const [savingPreferences, setSavingPreferences] = useState(false);

  useEffect(() => {
    const next = { name: repo.user.name || '', email: repo.user.email || '' };
    setIdentity(next); setSavedIdentity(next); setIdentityErrors({}); setIdentityFeedback(null);
  }, [repo.path]);

  const identityDirty = identity.name.trim() !== savedIdentity.name || identity.email.trim() !== savedIdentity.email;
  const preferencesDirty = draftTheme !== themePreference || draftPreferences.initialBranch.trim() !== savedPreferences.initialBranch
    || draftPreferences.fontSize !== savedPreferences.fontSize || draftPreferences.density !== savedPreferences.density;
  const preferencesAtDefaults = draftTheme === 'system' && draftPreferences.initialBranch === DEFAULT_PREFERENCES.initialBranch
    && draftPreferences.fontSize === DEFAULT_PREFERENCES.fontSize && draftPreferences.density === DEFAULT_PREFERENCES.density;

  function changeIdentity(field: keyof GitIdentity, value: string) {
    setIdentity((current) => ({ ...current, [field]: value }));
    setIdentityErrors((current) => ({ ...current, [field]: undefined }));
    setIdentityFeedback(null);
  }

  function resetIdentity() {
    setIdentity({ ...savedIdentity }); setIdentityErrors({}); setIdentityFeedback(null);
  }

  function changePreferences(patch: Partial<UserPreferences>) {
    setDraftPreferences((current) => ({ ...current, ...patch }));
    if ('initialBranch' in patch) setBranchError(null);
    setPreferencesFeedback(null);
  }

  function focusFirstInvalid(field: HTMLInputElement | null) {
    if (!field) return;
    window.requestAnimationFrame(() => { field.focus(); field.scrollIntoView({ block: 'center', behavior: 'smooth' }); });
  }

  async function submitIdentity(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (savingIdentity) return;
    const name = identity.name.trim(); const email = identity.email.trim();
    const errors: IdentityErrors = {};
    if (!name) errors.name = '请输入 Git 用户名。';
    else if (name.length > 120 || /[\u0000-\u001f\u007f]/.test(name)) errors.name = '用户名不能超过 120 个字符，也不能包含换行或控制字符。';
    if (!email) errors.email = '请输入 Git 邮箱。';
    else if (email.length > 254 || /\s/.test(email) || /[<>\u0000-\u001f\u007f]/.test(email) || !/^[^@\s]+@[^@\s]+$/.test(email)) errors.email = '请输入有效的 Git 邮箱地址。';
    setIdentityErrors(errors);
    if (errors.name || errors.email) {
      setIdentityFeedback({ tone: 'error', text: '请先修正标出的身份信息。' });
      focusFirstInvalid(errors.name ? nameRef.current : emailRef.current);
      return;
    }
    setSavingIdentity(true); setIdentityFeedback(null);
    try {
      const saved = await saveGitIdentity(repo.path, { name, email });
      setIdentity(saved); setSavedIdentity(saved);
      await refresh();
      setIdentityFeedback({ tone: 'success', text: '已保存。当前仓库的新提交将使用这个身份。' });
      toast('Git 身份已保存到当前仓库', 'success');
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : '保存 Git 身份失败，请稍后重试。';
      setIdentityFeedback({ tone: 'error', text: message });
      toast(message, 'error');
    } finally { setSavingIdentity(false); }
  }

  function submitPreferences(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (savingPreferences) return;
    const branch = draftPreferences.initialBranch.trim();
    if (!isValidInitialBranch(branch)) {
      setBranchError('分支名需为 1–120 个字符，只可包含字母、数字、点、下划线、斜杠和连字符；不能以连字符、点或斜杠开头，不能以点或斜杠结尾，不能包含 “..” 或连续的 “/”，任一段不能以 “.lock” 结尾，且不能为 HEAD。');
      setPreferencesFeedback({ tone: 'error', text: '请先修正初始分支名称。' });
      focusFirstInvalid(branchRef.current);
      return;
    }
    setSavingPreferences(true); setBranchError(null); setPreferencesFeedback(null);
    try {
      const saved = writePreferences({ ...draftPreferences, initialBranch: branch }, draftTheme);
      setDraftPreferences(saved); setSavedPreferences(saved);
      setPreferencesFeedback({ tone: 'success', text: '界面偏好已保存并立即生效。' });
      toast('界面偏好已保存', 'success');
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : '保存界面偏好失败。';
      setPreferencesFeedback({ tone: 'error', text: message });
    } finally { setSavingPreferences(false); }
  }

  const preview = (
    <div className="settings-preview" role="region" aria-label="界面效果预览" data-preview-theme={draftTheme} data-preview-size={draftPreferences.fontSize} data-preview-density={draftPreferences.density}>
      <span>效果预览</span>
      <div><GitBranch size={16} aria-hidden="true" /><strong title={repo.branch || undefined}>{repo.branch || '分离 HEAD'}</strong><span>{repo.counts.changed} 个改动</span></div>
      <div title={repo.head?.subject}>{repo.head?.subject || '等待首次提交'}</div>
    </div>
  );

  return (
    <div className="settings-page" data-settings-page>
      <header className="settings-page__header">
        <div>
          <h1>设置</h1>
        </div>
        {onClose ? <button type="button" className="icon-btn settings-close" aria-label="关闭设置" onClick={onClose}><X size={18} /></button> : null}
      </header>
      <div className="settings-repo-line"><Settings2 size={15} aria-hidden="true" /><span>当前仓库 <strong>{repo.name}</strong></span><code title={repo.path}>{repo.path}</code></div>
      <div className="settings-grid">
        <section className="settings-card" aria-labelledby={uid + '-identity-title'}>
          <header className="settings-card__head">
            <span className="settings-card__icon"><UserRound size={19} aria-hidden="true" /></span>
            <div><h2 id={uid + '-identity-title'}>Git 身份</h2><p>提交作者信息 · 仅写入当前仓库的本地配置</p></div>
          </header>
          <form className="settings-form" onSubmit={(event) => { void submitIdentity(event); }} noValidate>
            <div className="field">
              <label htmlFor={nameId}>Git 用户名</label>
              <input id={nameId} ref={nameRef} name="git-name" value={identity.name} onChange={(event) => changeIdentity('name', event.target.value)} autoComplete="name" placeholder="例如 Lin" aria-invalid={Boolean(identityErrors.name)} aria-describedby={nameId + '-hint' + (identityErrors.name ? ' ' + nameId + '-error' : '')} disabled={savingIdentity} />
              <small id={nameId + '-hint'}>显示在提交记录中。不会更改其他仓库或全局 Git 配置。</small>
              {identityErrors.name ? <p id={nameId + '-error'} className="settings-field-error">{identityErrors.name}</p> : null}
            </div>
            <div className="field">
              <label htmlFor={emailId}>Git 邮箱</label>
              <input id={emailId} ref={emailRef} name="git-email" type="email" value={identity.email} onChange={(event) => changeIdentity('email', event.target.value)} autoComplete="email" spellCheck={false} placeholder="you@example.com" aria-invalid={Boolean(identityErrors.email)} aria-describedby={emailId + '-hint' + (identityErrors.email ? ' ' + emailId + '-error' : '')} disabled={savingIdentity} />
              <small id={emailId + '-hint'}>用于关联提交与协作者。仅对当前仓库生效。</small>
              {identityErrors.email ? <p id={emailId + '-error'} className="settings-field-error">{identityErrors.email}</p> : null}
            </div>
            {identityFeedback ? <div className={cn('settings-feedback', 'settings-feedback--' + identityFeedback.tone)} role={identityFeedback.tone === 'error' ? 'alert' : 'status'}>{identityFeedback.tone === 'error' ? <CircleAlert size={16} aria-hidden="true" /> : <CircleCheck size={16} aria-hidden="true" />}<span>{identityFeedback.text}</span></div> : null}
            <div className="settings-form__actions">
              <button type="submit" className="btn btn--primary" disabled={!identityDirty || savingIdentity}>{savingIdentity ? <LoaderCircle size={16} className="spin" aria-hidden="true" /> : <UserRound size={16} aria-hidden="true" />}{savingIdentity ? '正在保存…' : '保存 Git 身份'}</button>
              <button type="button" className="btn btn--ghost btn--small" onClick={resetIdentity} disabled={!identityDirty || savingIdentity}>撤销更改</button>
            </div>
          </form>
        </section>
        <section className="settings-card" aria-labelledby={uid + '-preferences-title'}>
          <header className="settings-card__head">
            <span className="settings-card__icon"><Type size={19} aria-hidden="true" /></span>
            <div><h2 id={uid + '-preferences-title'}>初始分支与界面</h2><p>偏好保存在当前浏览器</p></div>
          </header>
          <form className="settings-form" onSubmit={submitPreferences} noValidate>
            <div className="field">
              <label htmlFor={branchId}>新仓库的初始分支</label>
              <div className="settings-input-with-icon"><GitBranch size={15} aria-hidden="true" /><input id={branchId} ref={branchRef} name="initial-branch" value={draftPreferences.initialBranch} onChange={(event) => changePreferences({ initialBranch: event.target.value })} placeholder="main" autoComplete="off" spellCheck={false} aria-invalid={Boolean(branchError)} aria-describedby={branchId + '-hint' + (branchError ? ' ' + branchId + '-error' : '')} />{draftPreferences.initialBranch !== savedPreferences.initialBranch ? <span className="settings-change-dot">未保存</span> : null}</div>
              <small id={branchId + '-hint'}>仅用于新建仓库，不改变已有分支。</small>
              {branchError ? <p id={branchId + '-error'} className="settings-field-error">{branchError}</p> : null}
            </div>
            <fieldset className="settings-fieldset">
              <legend>外观</legend>
              <div className="settings-options settings-themes">
                {(['system', 'light', 'dark'] as const).map((value) => (
                  <label key={value} className={cn('settings-option', draftTheme === value && 'is-selected')}>
                    <input type="radio" name="settings-theme" checked={draftTheme === value} value={value}
                      onChange={() => { setDraftTheme(value); setPreferencesFeedback(null); }} />
                    <strong>{value === 'system' ? '跟随系统' : value === 'light' ? '浅色' : '深色'}</strong>
                  </label>
                ))}
              </div>
            </fieldset>
            <fieldset className="settings-fieldset" aria-describedby={fontHintId}>
              <legend>字号</legend>
              <div className="settings-options">
                {FONT_SIZE_OPTIONS.map((option) => (
                  <label key={option.value} className={cn('settings-option', draftPreferences.fontSize === option.value && 'is-selected')} title={option.description}>
                    <input type="radio" name="settings-font-size" value={option.value} checked={draftPreferences.fontSize === option.value} onChange={() => changePreferences({ fontSize: option.value as FontSizePreference })} />
                    <span className="settings-option__copy"><strong>{option.label}</strong><small>{option.description}</small></span>
                  </label>
                ))}
              </div>
              <p id={fontHintId} className="settings-hint">保存后生效，适用于所有窗口宽度。</p>
            </fieldset>
            <fieldset className="settings-fieldset" aria-describedby={densityHintId}>
              <legend>显示密度</legend>
              <div className="settings-options settings-options--2">
                {DENSITY_OPTIONS.map((option) => (
                  <label key={option.value} className={cn('settings-option', draftPreferences.density === option.value && 'is-selected')}>
                    <input type="radio" name="settings-density" value={option.value} checked={draftPreferences.density === option.value} onChange={() => changePreferences({ density: option.value as DensityPreference })} />
                    <span className="settings-option__copy"><strong>{option.label}</strong><small>{option.description}</small></span>
                  </label>
                ))}
              </div>
              <p id={densityHintId} className="settings-hint">紧凑模式会缩小导航和工具栏间距。</p>
            </fieldset>
            {stacked && preview}
            {preferencesFeedback ? <div className={cn('settings-feedback', 'settings-feedback--' + preferencesFeedback.tone)} role={preferencesFeedback.tone === 'error' ? 'alert' : 'status'}>{preferencesFeedback.tone === 'error' ? <CircleAlert size={16} aria-hidden="true" /> : <CircleCheck size={16} aria-hidden="true" />}<span>{preferencesFeedback.text}</span></div> : null}
            <div className="settings-form__actions">
              <button type="submit" className="btn btn--primary" disabled={!preferencesDirty || savingPreferences}>{savingPreferences ? <LoaderCircle size={16} className="spin" aria-hidden="true" /> : <Settings2 size={16} aria-hidden="true" />}{savingPreferences ? '正在保存…' : '保存界面偏好'}</button>
              <button type="button" className="btn btn--ghost btn--small" onClick={() => { setDraftTheme('system'); setDraftPreferences({ ...DEFAULT_PREFERENCES }); setBranchError(null); setPreferencesFeedback(null); }} disabled={preferencesAtDefaults || savingPreferences}><RotateCcw size={14} aria-hidden="true" />恢复默认值</button>
            </div>
          </form>
        </section>
        {!stacked && preview}
      </div>
      <p className="settings-footnote">界面偏好保存在当前浏览器。Git 身份仅写入当前仓库。</p>
    </div>
  );
}

export function SettingsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.open) dialog.showModal();
    document.body.classList.add('has-settings');
    return () => {
      if (dialog.open) dialog.close();
      document.body.classList.remove('has-settings');
      const previous = previousFocusRef.current;
      window.requestAnimationFrame(() => {
        if (previous?.isConnected && previous.getClientRects().length > 0) previous.focus();
      });
    };
  }, [open]);
  if (!open) return null;
  return createPortal(
    <dialog ref={dialogRef} id="settings-dialog" className="modal settings-dialog" aria-label="设置" onCancel={(event) => { event.preventDefault(); onClose(); }} onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="settings-dialog__surface"><SettingsPage onClose={onClose} /></section>
    </dialog>,
    document.body,
  );
}
