import { spawn } from 'node:child_process';
import path from 'node:path';
import { GitrailError } from './git.mjs';

const CANCELLED = '__GITRAIL_CANCELLED__';
let pickerOpen = false;

export function buildDirectoryDialogScript() {
  return [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Windows.Forms",
    "[System.Windows.Forms.Application]::EnableVisualStyles()",
    "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
    "$dialog.Description = '选择 Git 仓库或目标文件夹'",
    "$dialog.ShowNewFolderButton = $true",
    "$initial = $env:GITRAIL_PICKER_INITIAL",
    "if ($initial) { if (Test-Path -LiteralPath $initial -PathType Container) { $dialog.SelectedPath = $initial } elseif (Test-Path -LiteralPath $initial) { $parent = Split-Path -Parent $initial; if (Test-Path -LiteralPath $parent -PathType Container) { $dialog.SelectedPath = $parent } } }",
    "$result = $dialog.ShowDialog()",
    "if ($result -eq [System.Windows.Forms.DialogResult]::OK -and $dialog.SelectedPath) { [Console]::Out.WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($dialog.SelectedPath))) } else { [Console]::Out.WriteLine('" + CANCELLED + "') }",
  ].join('; ');
}

function runPicker(initialPath) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(buildDirectoryDialogScript(), 'utf16le').toString('base64');
    const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-STA', '-EncodedCommand', encoded], {
      env: { ...process.env, GITRAIL_PICKER_INITIAL: initialPath || '' },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = ''; let stderr = ''; let settled = false;
    const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); if (error) reject(error); else resolve(value); };
    const timer = setTimeout(() => { child.kill(); finish(new GitrailError('目录选择窗口等待超时，请重试或直接输入路径。', { status: 504, code: 'DIRECTORY_PICKER_TIMEOUT' })); }, 10 * 60 * 1000);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => finish(new GitrailError('无法启动系统目录选择器：' + error.message, { status: 500, code: 'DIRECTORY_PICKER_FAILED' })));
    child.on('close', (code) => {
      const info = stdout.trim();
      if (code !== 0) return finish(new GitrailError('无法打开系统目录选择窗口，请直接输入目录路径。', { status: 500, code: 'DIRECTORY_PICKER_FAILED', detail: stderr.trim().slice(0, 1000) || null }));
      if (!info || info === CANCELLED) return finish(null, { path: null, cancelled: true });
      if (!/^[A-Za-z0-9+/=]+$/.test(info)) return finish(new GitrailError('系统目录选择器返回了无法识别的结果，请直接输入路径。', { status: 500, code: 'DIRECTORY_PICKER_FAILED' }));
      const selected = Buffer.from(info, 'base64').toString('utf8').trim();
      if (!selected) return finish(null, { path: null, cancelled: true });
      finish(null, { path: path.resolve(selected), cancelled: false });
    });
  });
}

export async function pickDirectory({ initialPath = '' } = {}) {
  if (process.platform !== 'win32') throw new GitrailError('当前系统不支持原生目录选择窗口，请直接输入目录路径。', { status: 501, code: 'DIRECTORY_PICKER_UNSUPPORTED' });
  if (pickerOpen) throw new GitrailError('目录选择窗口已经打开，请先完成当前选择。', { status: 409, code: 'DIRECTORY_PICKER_BUSY' });
  pickerOpen = true;
  try { return await runPicker(String(initialPath || '').trim().slice(0, 2048)); }
  finally { pickerOpen = false; }
}
