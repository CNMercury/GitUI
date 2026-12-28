import type { CommitSignature, SigningConfig, SigningFormat } from '../types';

export function signingFormatLabel(format: SigningFormat | null | undefined): string {
  if (format === 'openpgp') return 'GPG';
  if (format === 'ssh') return 'SSH';
  if (format === 'x509') return 'X.509';
  if (format === 'unknown') return '未知格式';
  return '';
}

export interface SigningConfigView {
  title: string;
  detail: string;
  /** Checkbox label when signed commits can be offered; null while signing is unavailable. */
  toggleLabel: string | null;
}

/** Copy for the commit panel's signing availability note/toggle. */
export function describeSigningConfig(config: SigningConfig): SigningConfigView {
  const formatLabel = signingFormatLabel(config.format) || 'GPG';
  if (config.available) {
    if (config.keySource === 'default') {
      return {
        title: 'GPG 签名已启用',
        detail: '未设置 user.signingkey，Git 会使用默认 GPG 密钥为提交签名；可在下方关闭本次签名。',
        toggleLabel: '使用 GPG 签名提交',
      };
    }
    return {
      title: formatLabel + ' 签名可用',
      detail: '已检测到 user.signingkey，可为这次提交附加 ' + formatLabel + ' 签名。',
      toggleLabel: '使用 ' + formatLabel + ' 签名提交',
    };
  }
  if (config.reason === 'UNSUPPORTED_SIGNING_FORMAT') {
    return {
      title: '暂不支持该签名格式',
      detail: '当前 gpg.format 为 ' + (signingFormatLabel(config.format) || '未知') + '，签名选项仅支持 GPG（openpgp）与 SSH；普通提交不受影响。',
      toggleLabel: null,
    };
  }
  if (config.reason === 'INVALID_SIGNING_KEY') {
    return {
      title: '签名密钥配置无效',
      detail: 'user.signingkey 的值无法用于签名，请检查 Git 配置后再试；普通提交不受影响。',
      toggleLabel: null,
    };
  }
  return {
    title: '尚未配置提交签名密钥',
    detail: '在 Git 配置中设置 user.signingkey（' + (config.format === 'ssh' ? 'SSH' : 'GPG') + '）后，这里会出现签名提交选项；不配置也可以照常普通提交。',
    toggleLabel: null,
  };
}

export interface SignatureView {
  label: string;
  detail: string;
  formatLabel: string;
  tooltip: string;
}

/** Copy for the commit detail panel's verification block. */
export function describeSignature(signature: CommitSignature): SignatureView {
  const formatLabel = signingFormatLabel(signature.format);
  const tooltipParts: string[] = [];
  if (signature.signer) tooltipParts.push('签名者：' + signature.signer);
  if (signature.fingerprint) tooltipParts.push('密钥指纹：' + signature.fingerprint);
  if (signature.keyId && signature.keyId !== signature.fingerprint) tooltipParts.push('密钥 ID：' + signature.keyId);
  if (signature.trust) tooltipParts.push('信任级别：' + signature.trust);
  if (signature.code) tooltipParts.push('Git 校验码：' + signature.code);
  const tooltip = tooltipParts.join('\n');

  if (signature.status === 'none') {
    return { label: '未签名', detail: '这个提交没有附加 GPG/SSH 签名。', formatLabel: '', tooltip };
  }
  if (signature.status === 'valid') {
    return {
      label: '签名有效',
      detail: '签名校验通过' + (signature.signer ? ' · 签名者 ' + signature.signer : '') + '。',
      formatLabel,
      tooltip,
    };
  }
  if (signature.status === 'invalid') {
    return { label: '已签名 · 签名无效', detail: '提交内容与签名不匹配，或签名已损坏。', formatLabel, tooltip };
  }
  if (!signature.signed) {
    return { label: '无法读取签名状态', detail: '当前无法读取这个提交的签名信息。', formatLabel, tooltip };
  }
  let detail = '签名存在，但当前环境无法验证。';
  if (signature.reason === 'missing-key') {
    detail = '本机缺少用于验证签名的公钥，无法确认签名者。';
  } else if (signature.reason === 'untrusted') {
    detail = signature.format === 'ssh'
      ? '签名者未通过受信任的 allowed_signers 校验（请在全局 Git 配置中设置 gpg.ssh.allowedSignersFile）。'
      : '签名存在，但签名密钥未被信任。';
  } else if (signature.reason === 'expired-signature') {
    detail = '签名已过期，无法确认有效性。';
  } else if (signature.reason === 'expired-key') {
    detail = '签名密钥已过期，无法确认有效性。';
  } else if (signature.reason === 'revoked-key') {
    detail = '签名密钥已吊销，无法确认有效性。';
  } else if (signature.reason === 'verification-unavailable') {
    detail = '当前环境无法执行签名校验（校验程序或配置不可用），只能确认签名存在。';
  }
  if (signature.signer) detail += ' 签名者：' + signature.signer + '。';
  return { label: '已签名 · 无法验证', detail, formatLabel, tooltip };
}
