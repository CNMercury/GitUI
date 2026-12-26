import { ApiError } from '../api';

// W3-specific API contract. Kept outside the shared src/api.ts and src/types.ts
// on purpose: the integrator wires the three new routes in server/index.mjs.

export type PatchScope = 'staged' | 'unstaged';
export type PatchAction = 'stage' | 'unstage' | 'discard';
export type ConflictChoice = 'ours' | 'theirs' | 'both';
export type ConflictKind = 'both-modified' | 'both-added' | 'modify-delete' | 'delete-modify' | 'added-by-us' | 'added-by-them' | 'both-deleted' | 'unknown';

export interface HunkLineSelection {
  hunk: number;
  lines: number[];
}

export interface ApplyPatchInput {
  file: string;
  scope: PatchScope;
  action: PatchAction;
  selections: HunkLineSelection[];
  /** Current raw diff text; hashed client-side to guard against stale selections. */
  patch: string;
}

export interface ApplyPatchResult {
  ok: true;
  file: string;
  scope: PatchScope;
  action: PatchAction;
  digest: string;
  applied: { hunks: number; lines: number };
  untrackedDiscard?: { deleted: boolean; remainingLines: number };
  output?: string;
}

export interface ConflictVersion {
  exists: boolean;
  mode: string | null;
  size: number;
  binary: boolean;
  text: string | null;
  truncated: boolean;
  lineCount: number | null;
}

export interface ConflictBlock {
  index: number;
  startLine: number;
  endLine: number;
  oursLabel: string | null;
  baseLabel: string | null;
  theirsLabel: string | null;
  ours: string[];
  base: string[] | null;
  theirs: string[];
}

export interface ConflictMarkerInfo { line: number; kind: string; text: string; }

export interface ConflictWorkbenchData {
  file: string;
  code: string;
  kind: ConflictKind;
  operation: string | null;
  conflicted: boolean;
  digest: string;
  working: { exists: boolean; binary: boolean; encodingInvalid: boolean; size: number; text: string | null; truncated: boolean; lineCount: number | null };
  base: ConflictVersion;
  ours: ConflictVersion;
  theirs: ConflictVersion;
  blocks: ConflictBlock[];
  /** Total blocks, including files too large or non-UTF-8 to return as preview blocks. */
  blockCount: number;
  residualMarkers: ConflictMarkerInfo[];
  markerCount: number;
  canApplyBlocks: boolean;
  /** Server-side gate for the file-row "mark resolved" action. */
  canMarkResolved: boolean;
}

export interface ResolveBlocksInput {
  file: string;
  digest: string;
  choices: ConflictChoice[];
}

export interface ResolveBlocksResult {
  ok: true;
  file: string;
  digest: string;
  strategy: 'blocks';
  choices: ConflictChoice[];
  blocks: number;
  staged: boolean;
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash)).map((value) => value.toString(16).padStart(2, '0')).join('');
}

async function readJson<T>(response: Response): Promise<T> {
  const data = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) {
    throw new ApiError(
      typeof data.error === 'string' && data.error ? data.error : '操作失败，请稍后重试。',
      response.status,
      typeof data.code === 'string' && data.code ? data.code : 'UNKNOWN',
      typeof data.detail === 'string' ? data.detail : null,
    );
  }
  return data as unknown as T;
}

async function send(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) } });
  } catch {
    throw new ApiError('无法连接本地 Gitrail 服务，请确认服务仍在运行。', 0, 'NETWORK_ERROR', null);
  }
}

export async function applyPatchSelection(repoPath: string, input: ApplyPatchInput): Promise<ApplyPatchResult> {
  const digest = await sha256Hex(input.patch);
  const response = await send('/api/patch/apply', {
    method: 'POST',
    body: JSON.stringify({ path: repoPath, file: input.file, scope: input.scope, action: input.action, selections: input.selections, digest }),
  });
  return readJson<ApplyPatchResult>(response);
}

export async function getConflictWorkbench(repoPath: string, file: string): Promise<ConflictWorkbenchData> {
  const query = new URLSearchParams({ path: repoPath, file });
  const response = await send('/api/conflict/workbench?' + query.toString());
  return readJson<ConflictWorkbenchData>(response);
}

export async function applyConflictBlocks(repoPath: string, input: ResolveBlocksInput): Promise<ResolveBlocksResult> {
  const response = await send('/api/conflict/blocks', {
    method: 'POST',
    body: JSON.stringify({ path: repoPath, ...input }),
  });
  return readJson<ResolveBlocksResult>(response);
}
