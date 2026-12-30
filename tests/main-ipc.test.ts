// Runs the real main process IPC handlers against real git repos, shells and
// file watchers. Only the Electron runtime itself is mocked.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const h = vi.hoisted(() => {
  const nodeFs = require('fs');
  const nodeOs = require('os');
  const nodePath = require('path');
  const home = nodeFs.realpathSync(nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'kraft-test-home-')));
  process.env.HOME = home;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  nodeFs.writeFileSync(
    nodePath.join(home, '.gitconfig'),
    '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n',
  );
  return {
    home,
    windowClosed: false,
    gitCalls: [] as string[][],
    crashAfterSpawn: false,
    invoke: new Map<string, (...args: any[]) => any>(),
    on: new Map<string, (...args: any[]) => any>(),
    pageEvents: new Map<string, (...args: any[]) => any>(),
    sent: [] as { id: number; channel: string; args: any[] }[],
  };
});

vi.mock('electron', async () => {
  const { EventEmitter } = await import('events');
  const { createPtyHost } = await import('../electron/pty-host-core');
  // Runs the real host code in this process
  const utilityProcess = {
    fork() {
      const child: any = new EventEmitter();
      const handle = createPtyHost(
        (...args: any[]) => require('node-pty').spawn(...args),
        (message) => setImmediate(() => {
          child.emit('message', message);
          if (h.crashAfterSpawn && message.type === 'spawned') child.emit('exit', 1);
        }),
      );
      child.postMessage = (message: any) => setImmediate(() => handle(message));
      return child;
    },
  };
  class BrowserWindow {
    static getAllWindows() { return []; }
    static getFocusedWindow() { return null; }
    webContents = { id: 99, on: (event: string, fn: any) => h.pageEvents.set(event, fn), send() {}, isDestroyed: () => false };
    on() {}
    loadFile() {}
    loadURL() {}
    isDestroyed() { return false; }
  }
  return {
    app: {
      on() {}, setName() {}, isReady: () => true, whenReady: () => Promise.resolve(),
      getPath: () => h.home, getVersion: () => '1.0.0', addRecentDocument() {}, clearRecentDocuments() {}, quit() {},
      dock: { setIcon() {}, setMenu() {} },
    },
    BrowserWindow,
    utilityProcess,
    ipcMain: {
      handle: (channel: string, fn: any) => h.invoke.set(channel, fn),
      on: (channel: string, fn: any) => h.on.set(channel, fn),
    },
    webContents: {
      fromId: (id: number) => ({
        isDestroyed: () => h.windowClosed,
        send: (channel: string, ...args: any[]) => h.sent.push({ id, channel, args }),
      }),
    },
    Menu: { buildFromTemplate: () => ({}), setApplicationMenu() {} },
    nativeImage: { createFromPath: () => ({}) },
    shell: {}, dialog: {}, clipboard: {},
  };
});
vi.mock('child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('child_process')>();
  const { promisify } = await import('util');
  const run = promisify(original.execFile);
  const execFile: any = (...args: any[]) => (original.execFile as any)(...args);
  execFile[promisify.custom] = (cmd: string, args: string[], opts: any) => {
    if (cmd === 'git') h.gitCalls.push(args);
    return run(cmd, args, opts);
  };
  return { ...original, execFile, default: { ...original, execFile } };
});
vi.mock('electron-updater', () => ({
  autoUpdater: { on() {}, checkForUpdates: async () => null },
}));

const eventFrom = (id: number) => ({ sender: { id } });
const invoke = (channel: string, ...args: any[]) => h.invoke.get(channel)!(eventFrom(1), ...args);
const emit = (windowId: number, channel: string, ...args: any[]) => h.on.get(channel)!(eventFrom(windowId), ...args);
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf-8' });
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kraft-test-')));
const write = (root: string, rel: string, content = 'x\n') => {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
};
const repo = (files: Record<string, string> = { 'a.txt': 'a\n' }) => {
  const root = tmp();
  git(root, 'init', '-q');
  for (const [f, c] of Object.entries(files)) write(root, f, c);
  if (Object.keys(files).length > 0) {
    git(root, 'add', '-A');
    git(root, 'commit', '-qm', 'init');
  }
  return root;
};

beforeAll(async () => {
  await import('../electron/main');
  await vi.waitFor(() => expect(h.invoke.has('install-update')).toBe(true));
});
beforeEach(() => { h.sent.length = 0; });
afterAll(() => { fs.rmSync(h.home, { recursive: true, force: true }); });

describe('git status', () => {
  it('returns real paths for names with spaces, quotes and non-ASCII characters', async () => {
    const root = repo({ 'my file.txt': 'a\n', 'שלום.txt': 'a\n', '.gitignore': 'é.log\n' });
    write(root, 'my file.txt', 'b\n');
    write(root, 'שלום.txt', 'b\n');
    write(root, 'new "q".txt');
    write(root, 'é.log');
    const res = await invoke('get-git-status', root);
    expect(res.files).toEqual({
      [path.join(root, 'my file.txt')]: 'modified',
      [path.join(root, 'שלום.txt')]: 'modified',
      [path.join(root, 'new "q".txt')]: 'untracked',
    });
    expect(res.ignored).toEqual([path.join(root, 'é.log')]);
  });

  it('reports a staged rename under its new name', async () => {
    const root = repo({ 'old name.txt': 'some content\n' });
    git(root, 'mv', 'old name.txt', 'new name.txt');
    const res = await invoke('get-git-status', root);
    expect(res.staged).toEqual({ [path.join(root, 'new name.txt')]: 'renamed' });
  });

  it('discards files inside an untracked directory', async () => {
    const root = repo();
    const file = write(root, 'newdir/file.txt');
    const { files } = await invoke('get-git-status', root);
    const res = await invoke('git-discard-changes', [], Object.keys(files), root);
    expect(res).toEqual({ success: true, error: null });
    expect(fs.existsSync(file)).toBe(false);
  });

  it('discards only the chosen file when its name contains glob characters', async () => {
    const root = repo({ '[id].ts': 'a\n', 'i.ts': 'a\n' });
    const chosen = write(root, '[id].ts', 'b\n');
    const other = write(root, 'i.ts', 'b\n');
    await invoke('git-discard-changes', [chosen], [], root);
    expect(fs.readFileSync(chosen, 'utf-8')).toBe('a\n');
    expect(fs.readFileSync(other, 'utf-8')).toBe('b\n');
  });

  it('reports an error when an untracked path cannot be discarded', async () => {
    const root = repo();
    write(root, 'dir/file.txt');
    const res = await invoke('git-discard-changes', [], [path.join(root, 'dir')], root);
    expect(res.success).toBe(false);
  });
});

describe('git status refresh', () => {
  it('starts one git process once the repo is known, and notices when the repo is gone', async () => {
    const root = repo({ 'a.txt': 'a\n', '.gitignore': 'out/\n' });
    write(root, 'out/deep/file.txt');
    await invoke('get-git-status', root);
    write(root, 'a.txt', 'b\n');
    h.gitCalls.length = 0;
    const res = await invoke('get-git-status', root);
    expect(h.gitCalls).toHaveLength(1);
    expect(res.files).toEqual({ [path.join(root, 'a.txt')]: 'modified' });
    expect(res.ignored).toEqual([path.join(root, 'out')]);
    fs.rmSync(path.join(root, '.git'), { recursive: true });
    expect((await invoke('get-git-status', root)).repoRoot).toBeNull();
  });
});

describe('repository without commits', () => {
  it('is recognised as a git repo with its branch name', async () => {
    const root = repo({});
    expect(await invoke('get-git-info', root)).toMatchObject({ isGitRepo: true, branch: 'main' });
  });

  it('shows a staged file as new in the diff view', async () => {
    const root = repo({});
    const file = write(root, 'a.txt', 'hello\n');
    git(root, 'add', '.');
    expect(await invoke('get-git-diff', file, root)).toEqual({ diff: null, isNew: true, content: 'hello\n' });
  });
});

describe('branch list', () => {
  it('hides the origin/HEAD alias but keeps branches that contain "HEAD"', async () => {
    const upstream = repo();
    git(upstream, 'branch', 'fix-HEAD-parsing');
    const clone = path.join(tmp(), 'clone');
    git(os.tmpdir(), 'clone', '-q', upstream, clone);
    const res = await invoke('git-list-branches', clone);
    expect(res.remote.sort()).toEqual(['origin/fix-HEAD-parsing', 'origin/main']);
  });

  it('does not list a detached HEAD as a local branch', async () => {
    const root = repo();
    git(root, 'checkout', '-q', '--detach');
    expect((await invoke('git-list-branches', root)).local).toEqual(['main']);
  });
});

describe('search', () => {
  const names = (root: string, res: any[]) => res.map(r => path.relative(root, r.path)).sort();

  it('applies the exclude pattern inside a git repo', async () => {
    const root = repo({ 'src/a.ts': 'needle\n', 'src/a.test.ts': 'needle\n', 'gen/b.ts': 'needle\n' });
    expect(names(root, await invoke('search-content', root, 'needle', { excludePattern: '*.test.ts' })))
      .toEqual(['gen/b.ts', 'src/a.ts']);
    expect(names(root, await invoke('search-content', root, 'needle', { excludePattern: 'gen' })))
      .toEqual(['src/a.test.ts', 'src/a.ts']);
    expect(names(root, await invoke('search-content', root, 'needle', { includePattern: '*.ts', excludePattern: '*.test.ts' })))
      .toEqual(['gen/b.ts', 'src/a.ts']);
  });

  it('applies the same exclude rules outside a git repo', async () => {
    const root = tmp();
    for (const f of ['src/a.ts', 'src/a.test.ts', 'gen/b.ts', 'src/gen/deep/c.ts']) write(root, f, 'needle\n');
    const search = async (excludePattern: string) => names(root, await invoke('search-content', root, 'needle', { excludePattern }));
    expect(await search('gen')).toEqual(['src/a.test.ts', 'src/a.ts']);
    expect(await search('*.test.ts')).toEqual(['gen/b.ts', 'src/a.ts', 'src/gen/deep/c.ts']);
    expect(await search('src/gen')).toEqual(['gen/b.ts', 'src/a.test.ts', 'src/a.ts']);
    git(root, 'init', '-q');
    expect(await search('gen')).toEqual(['src/a.test.ts', 'src/a.ts']);
    expect(await search('src/gen')).toEqual(['gen/b.ts', 'src/a.test.ts', 'src/a.ts']);
  });

  it('supports regex classes such as \\d inside a git repo', async () => {
    const root = repo({ 'a.txt': 'abc 123\n' });
    const res = await invoke('search-content', root, 'c \\d+', { useRegex: true });
    expect(res[0]?.matches[0]).toMatchObject({ lineNumber: 1, matchStart: 2, matchEnd: 7 });
  });

  it('returns real paths for non-ASCII names', async () => {
    const root = repo({ 'שלום.txt': 'needle\n' });
    expect(names(root, await invoke('search-content', root, 'needle'))).toEqual(['שלום.txt']);
    expect(await invoke('search-files', root, 'שלום')).toEqual([{ path: path.join(root, 'שלום.txt'), isDirectory: false }]);
  });
});

describe('watchers', () => {
  it('unwatching a file that is not watched does not throw', () => {
    const root = tmp();
    emit(1, 'watch-file', path.join(root, 'a.txt'));
    expect(() => emit(1, 'unwatch-file', path.join(root, 'b.txt'))).not.toThrow();
    emit(1, 'unwatch-file', path.join(root, 'a.txt'));
  });

  const cases = [
    { name: 'directory', watch: 'watch-directory', unwatch: 'unwatch-directory', event: 'directory-changed', target: (r: string) => r, touch: (r: string, i: number) => { write(r, `n${i}.txt`); } },
    { name: 'file', watch: 'watch-file', unwatch: 'unwatch-file', event: 'file-changed', target: (r: string) => path.join(r, 'a.txt'), touch: (r: string, i: number) => { write(r, 'a.txt', `${i}`); } },
    { name: 'git repo', watch: 'watch-git-repo', unwatch: 'unwatch-git-repo', event: 'git-changed', target: (r: string) => r, touch: (r: string, i: number) => { git(r, 'branch', `b${i}`); } },
  ];
  for (const c of cases) {
    it(`${c.name}: every window is notified, and one window closing its watch keeps the other alive`, async () => {
      const root = repo();
      const target = c.target(root);
      emit(1, c.watch, target);
      emit(2, c.watch, target);
      await sleep(300);
      h.sent.length = 0;
      c.touch(root, 1);
      await vi.waitFor(() => {
        expect(new Set(h.sent.filter(s => s.channel === c.event).map(s => s.id))).toEqual(new Set([1, 2]));
      }, 3000);

      emit(1, c.unwatch, target);
      await sleep(400);
      h.sent.length = 0;
      c.touch(root, 2);
      await vi.waitFor(() => expect(h.sent.some(s => s.channel === c.event && s.id === 2)).toBe(true), 3000);
      expect(h.sent.some(s => s.channel === c.event && s.id === 1)).toBe(false);
      emit(2, c.unwatch, target);
    });
  }

  it('a directory watched twice by one window survives a single unwatch', async () => {
    const root = tmp();
    emit(1, 'watch-directory', root);
    emit(1, 'watch-directory', root);
    emit(1, 'unwatch-directory', root);
    await sleep(300);
    h.sent.length = 0;
    write(root, 'n.txt');
    await vi.waitFor(() => expect(h.sent.some(s => s.channel === 'directory-changed')).toBe(true), 3000);
    emit(1, 'unwatch-directory', root);
  });

  it('keeps reporting index changes after git replaces the index file', async () => {
    const root = repo();
    emit(1, 'watch-git-repo', root);
    await sleep(300);
    for (let i = 0; i < 3; i++) {
      h.sent.length = 0;
      write(root, `f${i}.txt`);
      git(root, 'add', '.');
      await vi.waitFor(() => expect(h.sent.some(s => s.channel === 'git-changed'), `git add #${i + 1}`).toBe(true), 3000);
      await sleep(300);
    }
    emit(1, 'unwatch-git-repo', root);
  });

  it('watches a linked worktree', async () => {
    const root = repo();
    const wt = path.join(tmp(), 'wt');
    git(root, 'worktree', 'add', '-q', wt);
    emit(1, 'watch-git-repo', wt);
    await sleep(300);
    h.sent.length = 0;
    write(wt, 'f.txt');
    git(wt, 'add', '.');
    await vi.waitFor(() => expect(h.sent.some(s => s.channel === 'git-changed')).toBe(true), 3000);
    emit(1, 'unwatch-git-repo', wt);
  });
});

describe('persistence', () => {
  it('saving settings keeps keys that the caller did not send', async () => {
    await invoke('save-settings', { theme: 'a', zoomLevel: 2 });
    await invoke('save-settings', { theme: 'b' });
    expect(await invoke('get-settings')).toEqual({ theme: 'b', zoomLevel: 2 });
  });

  it('does not overwrite a different workspace whose name maps to the same filename', async () => {
    const a = await invoke('save-workspace', { name: 'שלום', groups: [1] });
    const b = await invoke('save-workspace', { name: 'עולם', groups: [2] });
    expect(a.filename).not.toBe(b.filename);
    expect((await invoke('load-workspace', a.filename)).groups).toEqual([1]);
    const again = await invoke('save-workspace', { name: 'שלום', groups: [3] });
    expect(again.filename).toBe(a.filename);
    expect((await invoke('list-workspaces')).length).toBe(2);
  });
});

describe.skipIf(!fs.existsSync('/bin/zsh'))('zsh terminal', () => {
  const integrationDirs = () => fs.readdirSync(os.tmpdir()).filter(d => d.startsWith('kraft-zsh-'));

  it('tracks a cwd that contains URL special characters', async () => {
    const root = tmp();
    const { id } = await invoke('create-terminal', { cwd: root, shell: '/bin/zsh' });
    try {
      await vi.waitFor(async () => expect(await invoke('terminal-get-cwd', id)).toBe(root), 10_000);
      for (const name of ['100% done', 'a#b?c', 'שלום é']) {
        const dir = path.join(root, name);
        fs.mkdirSync(dir);
        emit(1, 'terminal-write', id, `cd '${dir}'\r`);
        await vi.waitFor(async () => expect(await invoke('terminal-get-cwd', id)).toBe(dir), 3000);
      }
    } finally {
      emit(1, 'terminal-destroy', id);
    }
  });

  it('removes its temporary config directory when the terminal is closed', async () => {
    const before = new Set(integrationDirs());
    const { id } = await invoke('create-terminal', { cwd: h.home, shell: '/bin/zsh' });
    const created = integrationDirs().filter(d => !before.has(d));
    expect(created).toHaveLength(1);
    emit(1, 'terminal-destroy', id);
    await vi.waitFor(() => expect(integrationDirs()).not.toContain(created[0]), 3000);
  });

  it('rejects and cleans up when the shell cannot start', async () => {
    const before = integrationDirs().length;
    const failing = h.invoke.get('create-terminal')!(eventFrom(1), { cwd: h.home, shell: '/bin/zsh', cols: 'bad' });
    await expect(failing).rejects.toThrow();
    expect(integrationDirs()).toHaveLength(before);
  });

  it('does not publish a terminal whose helper process crashed while it was starting', async () => {
    h.crashAfterSpawn = true;
    try {
      await expect(invoke('create-terminal', { cwd: h.home, shell: '/bin/zsh' })).rejects.toThrow('ended');
    } finally {
      h.crashAfterSpawn = false;
    }
    const { id } = await invoke('create-terminal', { cwd: h.home, shell: '/bin/zsh' });
    emit(1, 'terminal-destroy', id);
  });

  it('ends a shell whose window closed while it was starting', async () => {
    const before = integrationDirs().length;
    h.windowClosed = true;
    try {
      await expect(invoke('create-terminal', { cwd: h.home, shell: '/bin/zsh' })).rejects.toThrow('window closed');
    } finally {
      h.windowClosed = false;
    }
    await vi.waitFor(() => expect(integrationDirs()).toHaveLength(before), 3000);
  });

  it('ends the shells of a window when its page is reloaded', async () => {
    const { id, pid } = await h.invoke.get('create-terminal')!(eventFrom(99), { cwd: h.home, shell: '/bin/zsh' });
    try {
      h.pageEvents.get('did-navigate')?.();
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), 3000);
    } finally {
      emit(99, 'terminal-destroy', id);
    }
  });
});
