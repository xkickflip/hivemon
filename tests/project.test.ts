import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  branchFromHead, fit, locateGit, repoFromGitDir, resolveProject, type GitLocation,
} from '../src/lib/project.js';
import { agentColumns } from '../src/lib/agents.js';

test('branchFromHead: symbolic ref, detached hash, junk', () => {
  assert.equal(branchFromHead('ref: refs/heads/main\n'), 'main');
  assert.equal(branchFromHead('ref: refs/heads/feat/x-y\n'), 'feat/x-y');
  assert.equal(branchFromHead('69676fd0c1a2b3c4d5e6f708192a3b4c5d6e7f80\n'), '69676fd');
  assert.equal(branchFromHead(''), null);
  assert.equal(branchFromHead(null), null);
  assert.equal(branchFromHead('garbage'), null);
});

test('repoFromGitDir: worktree, bare-repo worktree, submodule', () => {
  assert.equal(repoFromGitDir('/src/hivemon/.git/worktrees/project-column', '/wt/project-column'), 'hivemon');
  assert.equal(repoFromGitDir('/src/hivemon.git/worktrees/x', '/wt/x'), 'hivemon');
  assert.equal(repoFromGitDir('/src/app/.git/modules/lib', '/src/app/lib'), 'lib');
});

test('fit: ellipsis only when too long', () => {
  assert.equal(fit('project-column', 20), 'project-column');
  assert.equal(fit('project-column', 8), 'project…');
});

test('agentColumns: BRANCH shrinks then hides, then REPO hides, MODEL takes it back', () => {
  // hivemon (7): 36 fixed + model 12+1 + repo 7+1 + branch 30+1
  assert.deepEqual(agentColumns(200, 7), { modelW: 12, repoW: 7, branchW: 30 });
  assert.deepEqual(agentColumns(66, 7), { modelW: 12, repoW: 7, branchW: 8 });
  assert.deepEqual(agentColumns(65, 7), { modelW: 12, repoW: 7, branchW: 0 });
  assert.deepEqual(agentColumns(56, 7), { modelW: 12, repoW: 6, branchW: 0 });
  assert.deepEqual(agentColumns(55, 7), { modelW: 19, repoW: 0, branchW: 0 });
  assert.deepEqual(agentColumns(40, 7), { modelW: 6, repoW: 0, branchW: 0 });
  // REPO width follows the longest repo, within 4–16
  assert.equal(agentColumns(200, 2).repoW, 4);
  assert.equal(agentColumns(200, 40).repoW, 16);
});

test('resolveProject on a real tree: repo, subdir, worktree, branch switch', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hivemon-proj-'));
  try {
    const repo = path.join(root, 'myrepo');
    await mkdir(path.join(repo, '.git', 'worktrees', 'feat'), { recursive: true });
    await mkdir(path.join(repo, 'src', 'deep'), { recursive: true });
    await writeFile(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    await writeFile(path.join(repo, '.git', 'worktrees', 'feat', 'HEAD'), 'ref: refs/heads/feat-x\n');
    const wt = path.join(root, 'wts', 'feat');
    await mkdir(wt, { recursive: true });
    await writeFile(path.join(wt, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'feat')}\n`);

    const cache = new Map<string, GitLocation>();
    assert.deepEqual(await resolveProject(repo, cache), { repo: 'myrepo', branch: 'main' });
    assert.deepEqual(await resolveProject(path.join(repo, 'src', 'deep'), cache), { repo: 'myrepo', branch: 'main' });
    assert.deepEqual(await resolveProject(wt, cache), { repo: 'myrepo', branch: 'feat-x' });
    // branch switch shows without clearing the cache
    await writeFile(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/other\n');
    assert.deepEqual(await resolveProject(repo, cache), { repo: 'myrepo', branch: 'other' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('locateGit: relative gitdir resolves against the .git file folder', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'hivemon-proj-'));
  try {
    await mkdir(path.join(root, 'main', '.git', 'worktrees', 'w'), { recursive: true });
    await mkdir(path.join(root, 'w'));
    await writeFile(path.join(root, 'w', '.git'), 'gitdir: ../main/.git/worktrees/w\n');
    const loc = await locateGit(path.join(root, 'w'));
    assert.equal(loc.repo, 'main');
    assert.equal(loc.gitDir, path.join(root, 'main', '.git', 'worktrees', 'w'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
