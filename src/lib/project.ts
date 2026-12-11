/**
 * Which repo and branch an agent is working in, from its cwd.
 *
 * Reads the .git files directly instead of spawning `git` for every agent
 * on every scan. Walk up from the cwd to the first `.git`:
 * - a directory: that folder is the repo root, HEAD lives inside it
 * - a file: a worktree (or submodule). Its `gitdir: <path>` line points at
 *   `<repo>/.git/worktrees/<name>`, which names the main repo and holds
 *   this checkout's own HEAD.
 * Outside a repo the directory name stands in, with no branch.
 */
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

export interface Project {
  /** repo name (the main repo's folder, also for worktrees) */
  repo: string;
  /** branch name, a short hash when HEAD is detached, null outside a repo */
  branch: string | null;
}

/** Minimal fs surface, so tests can fake a tree. */
export interface ProjectFs {
  /** 'dir' | 'file' | null when missing */
  kind(p: string): Promise<'dir' | 'file' | null>;
  read(p: string): Promise<string | null>;
}

export const nodeFs: ProjectFs = {
  async kind(p) {
    try {
      const st = await stat(p);
      return st.isDirectory() ? 'dir' : 'file';
    } catch {
      return null;
    }
  },
  async read(p) {
    try {
      return await readFile(p, 'utf8');
    } catch {
      return null;
    }
  },
};

/** Where a cwd's checkout keeps its HEAD, and the repo it belongs to.
 *  This part never changes for a cwd, so it is what gets cached. */
export interface GitLocation {
  repo: string;
  /** directory holding this checkout's HEAD, or null outside a repo */
  gitDir: string | null;
}

/** Repo name from a worktree/submodule gitdir path:
 *  `/src/hivemon/.git/worktrees/x` → hivemon,
 *  `/src/hivemon.git/worktrees/x` (bare) → hivemon. */
export function repoFromGitDir(gitDir: string, checkoutRoot: string): string {
  const norm = gitDir.replace(/\\/g, '/');
  const wt = norm.match(/^(.*)\/worktrees\/[^/]+\/?$/);
  if (wt) {
    const common = wt[1]; // <repo>/.git or <repo>.git
    if (path.posix.basename(common) === '.git') return path.posix.basename(path.posix.dirname(common));
    return path.posix.basename(common).replace(/\.git$/, '');
  }
  // submodule (`.git/modules/<name>`) or anything else: the checkout's own folder
  return path.basename(checkoutRoot);
}

/** Find the .git for a cwd by walking up. */
export async function locateGit(cwd: string, fs: ProjectFs = nodeFs): Promise<GitLocation> {
  let dir = path.resolve(cwd);
  for (;;) {
    const dotGit = path.join(dir, '.git');
    const kind = await fs.kind(dotGit);
    if (kind === 'dir') return { repo: path.basename(dir), gitDir: dotGit };
    if (kind === 'file') {
      const text = await fs.read(dotGit);
      const m = text?.match(/^gitdir:\s*(.+?)\s*$/m);
      if (m) {
        const gitDir = path.resolve(dir, m[1]);
        return { repo: repoFromGitDir(gitDir, dir), gitDir };
      }
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return { repo: path.basename(path.resolve(cwd)) || cwd, gitDir: null };
}

/** Branch from a HEAD file's contents: `ref: refs/heads/x` → x,
 *  a detached hash → its first 7 characters. */
export function branchFromHead(head: string | null): string | null {
  const text = head?.trim();
  if (!text) return null;
  const ref = text.match(/^ref:\s*(?:refs\/heads\/)?(.+)$/);
  if (ref) return ref[1];
  return /^[0-9a-f]{7,}$/i.test(text) ? text.slice(0, 7) : null;
}

/** Resolve a cwd to repo + branch. The git location is cached per cwd;
 *  HEAD is re-read every call (one small file) so branch switches show. */
export async function resolveProject(
  cwd: string,
  cache: Map<string, GitLocation>,
  fs: ProjectFs = nodeFs
): Promise<Project> {
  let loc = cache.get(cwd);
  if (!loc) {
    loc = await locateGit(cwd, fs);
    cache.set(cwd, loc);
  }
  if (!loc.gitDir) return { repo: loc.repo, branch: null };
  return { repo: loc.repo, branch: branchFromHead(await fs.read(path.join(loc.gitDir, 'HEAD'))) };
}

/** Text cut to a width with an ellipsis when it doesn't fit. */
export const fit = (s: string, width: number): string =>
  s.length > width ? s.slice(0, Math.max(0, width - 1)) + '…' : s;
