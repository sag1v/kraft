import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const h = vi.hoisted(() => {
  const nodeFs = require('fs');
  const home = nodeFs.mkdtempSync(require('path').join(require('os').tmpdir(), 'kraft-agent-'));
  process.env.HOME = home;
  return { home };
});

import { AgentManager, ClaudeCodeProvider } from '../electron/agent-providers';

afterEach(() => { vi.useRealTimers(); });
afterAll(() => { fs.rmSync(h.home, { recursive: true, force: true }); });

describe('ClaudeCodeProvider', () => {
  it('finds the session log of a project whose path contains dots and spaces', async () => {
    const claude = path.join(h.home, '.claude');
    // Claude Code replaces every non-alphanumeric character of the cwd with "-"
    const project = path.join(claude, 'projects', '-work-my-app-v1-2-x');
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(path.join(claude, 'sessions'));
    fs.writeFileSync(path.join(project, 's1.jsonl'), '');
    fs.writeFileSync(path.join(claude, 'sessions', '42.json'), JSON.stringify({ sessionId: 's1', cwd: '/work/my_app v1.2/x' }));
    const watcher = await new ClaudeCodeProvider().watchSession(42, '/');
    expect(watcher).not.toBeNull();
    watcher!.stop();
  });
});

describe('AgentManager', () => {
  it('stops the session watcher when the terminal closes while the agent is being detected', async () => {
    vi.useFakeTimers();
    const manager = new AgentManager();
    const stop = vi.fn();
    let finishWatch!: (w: any) => void;
    const watchSession = vi.fn(() => new Promise(r => { finishWatch = r; }));
    (manager as any).providers = [{
      id: 'x', displayName: 'X', detect: async () => ({ agentId: 'x', displayName: 'X' }), watchSession,
    }];
    (manager as any).getDescendantPids = async () => [];
    const onDirs = vi.fn();
    manager.setOnContextDirsChanged(onDirs);

    manager.registerTerminal('t1', 1, '/');
    await vi.advanceTimersByTimeAsync(3000);
    expect(watchSession).toHaveBeenCalledTimes(1);
    manager.unregisterTerminal('t1');
    finishWatch({ stop, getContextDirs: () => [], onContextDirsChanged() {}, onSessionEnded() {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(onDirs).not.toHaveBeenCalled();
  });
});
