import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getGitIdentity, saveGitIdentity, validateGitIdentity } from '../server/settings.mjs';
import { buildDirectoryDialogScript, pickDirectory } from '../server/directory-picker.mjs';
import { initRepository, isValidInitialBranchName } from '../server/repos.mjs';

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gitrail-w7-settings-'));
// The negative fixture is sandbox itself. Stop Git discovery at the temp parent so a
// TMPDIR inside the checkout cannot turn that fixture into an outer worktree/repository.
const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
process.env.GIT_CEILING_DIRECTORIES = path.dirname(sandbox);
const emptyGlobal = path.join(sandbox, 'empty.gitconfig');
fs.writeFileSync(emptyGlobal, '');
process.env.GIT_CONFIG_GLOBAL = emptyGlobal;
process.env.GIT_CONFIG_NOSYSTEM = '1';
const repo = path.join(sandbox, 'repo');
fs.mkdirSync(repo);
execFileSync('git', ['init', '-b', 'main', repo], { stdio: 'ignore', env: process.env });
let checks = 0;
function ok(value, message) { assert.ok(value, message); checks += 1; }
function equal(actual, expected, message) { assert.equal(actual, expected, message); checks += 1; }

try {
  const isolationProbe = spawnSync('git', ['-C', sandbox, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', env: process.env, windowsHide: true });
  equal(isolationProbe.status === 0, false, 'sandbox is not resolved to an enclosing Git repository');
  const initial = await getGitIdentity(repo);
  equal(initial.user.name, '', 'new repo has no identity name');
  equal(initial.user.email, '', 'new repo has no identity email');
  const saved = await saveGitIdentity(repo, { name: '  W7 Test  ', email: '  w7@example.com  ' });
  equal(saved.user.name, 'W7 Test', 'saved name is trimmed');
  equal(saved.user.email, 'w7@example.com', 'saved email is trimmed');
  equal(execFileSync('git', ['-C', repo, 'config', '--local', '--get', 'user.name'], { encoding: 'utf8' }).trim(), 'W7 Test', 'name is written to repo-local config');
  equal(execFileSync('git', ['-C', repo, 'config', '--local', '--get', 'user.email'], { encoding: 'utf8' }).trim(), 'w7@example.com', 'email is written to repo-local config');
  const updated = await saveGitIdentity(repo, { name: 'W7 Updated', email: 'updated@example.com' });
  equal(updated.user.name, 'W7 Updated', 'identity can be updated');
  equal(fs.readFileSync(emptyGlobal, 'utf8'), '', 'global git config is never modified');
  assert.throws(() => validateGitIdentity({ name: '', email: 'a@b.c' }), (error) => error.code === 'INVALID_GIT_NAME');
  assert.throws(() => validateGitIdentity({ name: 'ok', email: 'not-an-email' }), (error) => error.code === 'INVALID_GIT_EMAIL');
  assert.throws(() => validateGitIdentity({ name: 'ok', email: 'a b@example.com' }), (error) => error.code === 'INVALID_GIT_EMAIL');
  await assert.rejects(saveGitIdentity(sandbox, { name: 'x', email: 'x@example.com' }), (error) => Boolean(error.code));
  checks += 4;
  equal(typeof pickDirectory, 'function', 'directory picker module loads');
  if (process.platform === 'win32') {
    const psFile = path.join(sandbox, 'dialog-parse.ps1');
    fs.writeFileSync(psFile, '\ufeff' + buildDirectoryDialogScript(), 'utf8');
    const parser = "$errors=$null; $tokens=$null; [System.Management.Automation.Language.Parser]::ParseFile($env:W7_PS_SCRIPT_PATH,[ref]$tokens,[ref]$errors) | Out-Null; if($errors.Count){ $errors | ForEach-Object { Write-Output $_.Message }; exit 1 } else { Write-Output 'PARSE_OK' }";
    const parsed = execFileSync('powershell.exe', ['-NoProfile', '-Command', parser], { encoding: 'utf8', env: { ...process.env, W7_PS_SCRIPT_PATH: psFile }, windowsHide: true }).trim();
    equal(parsed, 'PARSE_OK', 'Windows 原生目录窗口脚本可被 PowerShell 解析');
  }
  for (const valid of ['main', 'feature/search', 'dotted.name', 'a./b']) {
    equal(isValidInitialBranchName(valid), true, 'valid initial branch: ' + valid);
  }
  for (const invalid of ['.hidden', 'a/.hidden', 'foo.lock', 'a/b.lock/c', 'a//b', '/abs', 'a/', 'HEAD', 'a..b', 'a/lock.', '-dash']) {
    equal(isValidInitialBranchName(invalid), false, 'invalid initial branch: ' + invalid);
  }
  const badInit = path.join(sandbox, 'bad-init');
  await assert.rejects(initRepository(badInit, { initialBranch: '.hidden' }), (error) => error.code === 'INVALID_BRANCH_NAME');
  ok(!fs.existsSync(badInit), 'invalid initial branch is rejected before creating the target directory');
  console.log('W7_SETTINGS_OK checks=' + checks);
} finally {
  if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
  else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
  fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
