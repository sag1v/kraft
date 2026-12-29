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
      id: 'x', displayName: 'X', candidatePids: async () => [1], detect: async () => ({ agentId: 'x', displayName: 'X' }), watchSession,
    }];
    (manager as any).getProcessChildren = async () => new Map();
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

  const setup = (candidates: number[]) => {
    vi.useFakeTimers();
    const manager = new AgentManager();
    const detect = vi.fn(async (_pid: number) => ({ agentId: 'x', displayName: 'X' }));
    (manager as any).providers = [{
      id: 'x', displayName: 'X', candidatePids: async () => candidates, detect, watchSession: async () => null,
    }];
    // 10 -> 11 -> 12 and 20 -> 21
    const scan = vi.fn(async () => new Map([[10, [11]], [11, [12]], [20, [21]]]));
    (manager as any).getProcessChildren = scan;
    const detected = vi.fn();
    manager.setOnAgentDetected(detected);
    manager.registerTerminal('a', 10, '/');
    manager.registerTerminal('b', 20, '/');
    return { manager, scan, detect, detected };
  };

  it('does not list processes when no agent can be running', async () => {
    const { manager, scan } = setup([]);
    await vi.advanceTimersByTimeAsync(9000);
    expect(scan).not.toHaveBeenCalled();
    manager.stopAll();
  });

  it('uses one process scan for all terminals and finds a nested agent', async () => {
    const { manager, scan, detect, detected } = setup([12, 999]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(detected.mock.calls).toEqual([['a', 'x']]);
    expect(detect.mock.calls.map(c => c[0])).toEqual([12]);
    manager.stopAll();
    await vi.advanceTimersByTimeAsync(9000);
    expect(scan).toHaveBeenCalledTimes(1);
  });

  it('reads the real process tree', async () => {
    const children: Map<number, number[]> = await (new AgentManager() as any).getProcessChildren();
    expect(children.get(process.ppid)).toContain(process.pid);
  });
});
