// @vitest-environment jsdom
// Renders the real provider and panels. Only the preload bridge (window.api) is faked.
import { execFileSync } from 'child_process';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorView } from '@codemirror/view';
import { AppProvider, useAppContext } from '../src/context/AppContext';
import { EditorPanel } from '../src/components/EditorPanel';
import { Explorer } from '../src/components/Explorer';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => {};
Range.prototype.getClientRects = () => [] as any;
Range.prototype.getBoundingClientRect = () => new DOMRect();

let ctx: ReturnType<typeof useAppContext>;
function Probe() { ctx = useAppContext(); return null; }

let root: Root;
let host: HTMLDivElement;
let disk: Record<string, string>;
let saved: Record<string, any>;
let api: Record<string, any>;
let dirListener: ((dir: string) => void) | null;
let terminals: number;

const settle = (ms = 0) => act(async () => { await new Promise(r => setTimeout(r, ms)); });
const run = async (fn: () => unknown) => { await act(async () => { await fn(); }); await settle(); };
const editor = () => EditorView.findFromDOM(host.querySelector<HTMLElement>('.cm-editor')!)!;
const type = (text: string) => run(() => editor().dispatch({ changes: { from: 0, insert: text } }));
const save = () => run(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true })));

async function mount(ui: React.ReactNode, settings: Record<string, any> = {}) {
  saved = settings;
  await act(async () => { root.render(<AppProvider><Probe />{ui}</AppProvider>); });
  await settle();
  await run(() => ctx.createGroup());
}

beforeEach(() => {
  disk = {}; dirListener = null; terminals = 0;
  const entries = (dir: string, showHidden?: boolean) => {
    const names = new Map<string, boolean>();
    for (const f of Object.keys(disk)) {
      if (!f.startsWith(dir + '/')) continue;
      const [first, ...rest] = f.slice(dir.length + 1).split('/');
      if (showHidden || !first.startsWith('.')) names.set(first, rest.length > 0);
    }
    return [...names].map(([name, isDirectory]) => ({ name, path: `${dir}/${name}`, isDirectory, isFile: !isDirectory, isSymlink: false }));
  };
  api = {
    getHomeDir: async () => '/home',
    getSettings: async () => saved,
    saveSettings: vi.fn(async () => true),
    createTerminal: async () => ({ id: `t${++terminals}`, pid: terminals }),
    destroyTerminal() {},
    readFile: async (p: string) => ({ error: null, content: disk[p] }),
    writeFile: async (p: string, c: string) => { disk[p] = c; return { error: null }; },
    writeTerminal: vi.fn(),
    readDirectory: async (d: string, _skip?: boolean, _max?: number, hidden?: boolean) => ({ entries: entries(d, hidden), truncated: false, totalCount: 0 }),
    getGitInfo: async () => ({ branch: null, repoName: null, isGitRepo: false, aheadCount: 0 }),
    getGitStatus: async () => ({ files: {}, staged: {}, ignored: [], repoRoot: null }),
    getPlatform: async () => 'darwin',
    watchDirectory() {}, unwatchDirectory() {},
    onDirectoryChanged: (cb: any) => { dirListener = cb; return () => {}; },
  };
  (window as any).api = api;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

describe('editor', () => {
  it('writes edits to the visible file after switching between tabs', async () => {
    disk = { '/p/a': 'AAA', '/p/b': 'BBB', '/p/c': 'CCC' };
    await mount(<EditorPanel />);
    for (const f of ['/p/a', '/p/b', '/p/a', '/p/c', '/p/b']) await run(() => ctx.setOpenFilePath(f));
    expect(editor().state.doc.toString()).toBe('BBB');
    await type('edit ');
    await save();
    expect(disk).toEqual({ '/p/a': 'AAA', '/p/b': 'edit BBB', '/p/c': 'CCC' });
    await run(() => ctx.setOpenFilePath('/p/a'));
    expect(editor().state.doc.toString()).toBe('AAA');
  });

  it('keeps unsaved edits when the user visits another terminal tab', async () => {
    disk = { '/p/draft': 'text' };
    await mount(<EditorPanel />);
    const first = ctx.activeGroupId!;
    await run(() => ctx.setOpenFilePath('/p/draft'));
    await type('unsaved ');
    await run(() => ctx.createGroup());
    await run(() => ctx.setActiveGroup(first));
    expect(editor().state.doc.toString()).toBe('unsaved text');
    await save();
    expect(disk['/p/draft']).toBe('unsaved text');
  });

  it('drops unsaved edits when the file tab is closed', async () => {
    disk = { '/p/closed': 'text' };
    await mount(<EditorPanel />);
    await run(() => ctx.setOpenFilePath('/p/closed'));
    await type('unsaved ');
    await run(() => ctx.closeFileTab('/p/closed'));
    await run(() => ctx.setOpenFilePath('/p/closed'));
    expect(editor().state.doc.toString()).toBe('text');
  });
});

describe('explorer', () => {
  it('applies the hidden files setting right away', async () => {
    disk = { '/home/.env': '', '/home/a.ts': '' };
    await mount(<Explorer />);
    await settle(20);
    expect(host.querySelector('[data-path="/home/.env"]')).not.toBeNull();
    await run(() => ctx.updateSettings({ showHiddenFiles: false }));
    expect(host.querySelector('[data-path="/home/a.ts"]')).not.toBeNull();
    expect(host.querySelector('[data-path="/home/.env"]')).toBeNull();
  });

  it('"CD to Here" uses double quotes on Windows, where cmd.exe does not know single quotes', async () => {
    api.getPlatform = async () => 'win32';
    disk = { '/home/my dir/f': '' };
    await mount(<Explorer />);
    await settle(20);
    await run(() => host.querySelector('[data-path="/home/my dir"]')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })));
    const button = [...host.querySelectorAll('button')].find(b => b.textContent === 'CD to Here')!;
    await run(() => button.click());
    expect(api.writeTerminal.mock.calls[0][1]).toBe('cd "/home/my dir"\r');
  });

  it('"CD to Here" does not let the shell expand the folder name', async () => {
    const dir = `/home/$(echo ran) \`echo ran\` "it's"`;
    disk = { [`${dir}/f`]: '' };
    await mount(<Explorer />);
    await settle(20);
    const row = [...host.querySelectorAll<HTMLElement>('.tree-row')].find(r => r.dataset.path === dir)!;
    await run(() => row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })));
    const button = [...host.querySelectorAll('button')].find(b => b.textContent === 'CD to Here')!;
    await run(() => button.click());
    const command = api.writeTerminal.mock.calls[0][1].replace('\r', '');
    const target = execFileSync('sh', ['-c', `cd() { printf %s "$1"; }; ${command}`], { encoding: 'utf-8' });
    expect(target).toBe(dir);
  });

  it('refreshes an expanded nested folder when files change on disk', async () => {
    disk = { '/home/src/old.ts': '' };
    await mount(<Explorer />);
    await settle(20);
    const row = (p: string) => host.querySelector<HTMLElement>(`[data-path="${p}"]`);
    await run(() => row('/home/src')!.click());
    expect(row('/home/src/old.ts')).not.toBeNull();
    disk = { '/home/src/new.ts': '' };
    await run(() => dirListener!('/home'));
    await settle(400);
    expect(row('/home/src/new.ts')).not.toBeNull();
    expect(row('/home/src/old.ts')).toBeNull();
  });
});

describe('settings', () => {
  it('restores minimized panels after a restart', async () => {
    await mount(null, { defaultLayout: 'watch-shit-done' });
    await run(() => ctx.setPanelVisibility('editor', false));
    const stored = { ...saved, ...api.saveSettings.mock.calls.at(-1)![0] };

    await act(async () => root.unmount());
    root = createRoot(host);
    await mount(null, stored);
    expect(ctx.panelVisibility).toEqual({ explorer: true, editor: false, terminal: true });
    expect(ctx.panelLayout).toEqual([['explorer', 'terminal'], ['explorer', 'editor']]);
  });

  it('keeps the terminal in the layout when a panel was opened from the terminal-only preset', async () => {
    await mount(null);
    await run(() => ctx.setLayout('get-shit-done'));
    await run(() => ctx.setPanelVisibility('editor', true));
    const stored = { ...api.saveSettings.mock.calls.at(-1)![0] };

    await act(async () => root.unmount());
    root = createRoot(host);
    await mount(null, stored);
    expect(new Set(ctx.panelLayout.flat())).toEqual(new Set(['explorer', 'editor', 'terminal']));
    expect(ctx.panelVisibility.terminal).toBe(true);
  });

  it('does not send back stale values that other code owns', async () => {
    const group = { id: 'g', label: 'x', rows: [], rowPcts: [], focusedPaneId: '' };
    await mount(null, { theme: 'kraft-dark', zoomLevel: 2, recentlyClosedGroups: [{ group, index: 0 }] });
    expect(ctx.recentlyClosedGroups).toHaveLength(1);
    await run(() => ctx.updateSettings({ fontSize: 20 }));
    const payload = api.saveSettings.mock.calls.at(-1)![0];
    expect(payload.fontSize).toBe(20);
    expect(payload).not.toHaveProperty('zoomLevel');
    expect(payload).not.toHaveProperty('recentlyClosedGroups');
  });
});
