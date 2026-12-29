import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPtyHost, FLUSH_INTERVAL_MS, HIGH_WATER_CHARS, type HostMessage } from '../electron/pty-host-core';

let sent: HostMessage[];
let output: (data: string) => void;
let exit: (e: { exitCode: number }) => void;
let shell: Record<string, any>;
let handle: ReturnType<typeof createPtyHost>;
const data = () => sent.filter(m => m.type === 'data').map(m => (m as any).data);

beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
  shell = {
    pid: 7, pause: vi.fn(), resume: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn(),
    onData: (fn: any) => { output = fn; }, onExit: (fn: any) => { exit = fn; },
  };
  handle = createPtyHost(() => shell, m => sent.push(m));
  handle({ type: 'spawn', key: 1, file: 'sh', args: [], options: {} as any });
});
afterEach(() => { vi.useRealTimers(); });

describe('terminal host', () => {
  it('sends the first chunk at once and merges the ones that follow', () => {
    output('a');
    expect(data()).toEqual(['a']);
    output('b');
    output('c');
    expect(data()).toEqual(['a']);
    vi.advanceTimersByTime(FLUSH_INTERVAL_MS);
    expect(data()).toEqual(['a', 'bc']);
    vi.advanceTimersByTime(FLUSH_INTERVAL_MS);
    output('d');
    expect(data()).toEqual(['a', 'bc', 'd']);
  });

  it('pauses the program when the screen falls behind and resumes it later', () => {
    output('x'.repeat(HIGH_WATER_CHARS));
    expect(shell.pause).not.toHaveBeenCalled();
    output('x');
    vi.advanceTimersByTime(FLUSH_INTERVAL_MS);
    expect(shell.pause).toHaveBeenCalledTimes(1);
    handle({ type: 'ack', key: 1, chars: 1000 });
    expect(shell.resume).not.toHaveBeenCalled();
    handle({ type: 'ack', key: 1, chars: HIGH_WATER_CHARS });
    expect(shell.resume).toHaveBeenCalledTimes(1);
  });

  it('resumes when a newly mounted terminal resets the count', () => {
    output('x'.repeat(HIGH_WATER_CHARS + 1));
    expect(shell.pause).toHaveBeenCalledTimes(1);
    handle({ type: 'ack', key: 1, chars: Infinity });
    expect(shell.resume).toHaveBeenCalledTimes(1);
  });

  it('sends the remaining output before the exit message', () => {
    output('a');
    output('last words');
    exit({ exitCode: 3 });
    expect(sent.slice(-2)).toEqual([
      { type: 'data', key: 1, data: 'last words' },
      { type: 'exit', key: 1, exitCode: 3 },
    ]);
  });

  it('reports a shell that cannot start', () => {
    const failing = createPtyHost(() => { throw new Error('no such shell'); }, m => sent.push(m));
    failing({ type: 'spawn', key: 2, file: 'x', args: [], options: {} as any });
    expect(sent.at(-1)).toEqual({ type: 'spawn-error', key: 2, error: 'no such shell' });
  });
});
