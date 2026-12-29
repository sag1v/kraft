import { execFile } from 'child_process';
import { promisify } from 'util';
import type { AgentProvider, AgentSessionWatcher, AgentContextDir } from './types';
import { ClaudeCodeProvider } from './claude-code';

const execFileAsync = promisify(execFile);

interface TrackedTerminal {
  terminalPid: number;
  cwd: string;
  watcher: AgentSessionWatcher | null;
  detectedAgent: string | null;
  agentPid: number | null;
}

const POLL_INTERVAL_MS = 3000;

export class AgentManager {
  private providers: AgentProvider[] = [];
  private terminals = new Map<string, TrackedTerminal>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  private onDirsChanged: ((terminalId: string, dirs: AgentContextDir[]) => void) | null = null;
  private onDetected: ((terminalId: string, agentId: string) => void) | null = null;
  private onExited: ((terminalId: string) => void) | null = null;

  constructor() {
    this.providers.push(new ClaudeCodeProvider());
  }

  setOnContextDirsChanged(callback: (terminalId: string, dirs: AgentContextDir[]) => void) {
    this.onDirsChanged = callback;
  }

  setOnAgentDetected(callback: (terminalId: string, agentId: string) => void) {
    this.onDetected = callback;
  }

  setOnAgentExited(callback: (terminalId: string) => void) {
    this.onExited = callback;
  }

  registerTerminal(terminalId: string, terminalPid: number, cwd: string) {
    const tracked: TrackedTerminal = {
      terminalPid,
      cwd,
      watcher: null,
      detectedAgent: null,
      agentPid: null,
    };

    this.terminals.set(terminalId, tracked);
    this.pollTimer ??= setInterval(() => this.poll(), POLL_INTERVAL_MS);
  }

  unregisterTerminal(terminalId: string) {
    const tracked = this.terminals.get(terminalId);
    if (!tracked) return;

    tracked.watcher?.stop();
    this.terminals.delete(terminalId);
    if (this.terminals.size === 0 && this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  getContextDirs(terminalId: string): AgentContextDir[] {
    return this.terminals.get(terminalId)?.watcher?.getContextDirs() ?? [];
  }

  /** One scan serves all terminals, and it lists processes only when an agent can be running. */
  private async poll() {
    if (this.polling) return;
    this.polling = true;
    try {
      const waiting = [...this.terminals].filter(([, tracked]) => !tracked.watcher);
      if (waiting.length === 0) return;
      const candidates = new Set((await Promise.all(this.providers.map(p => p.candidatePids()))).flat());
      if (candidates.size === 0 && waiting.every(([, tracked]) => tracked.agentPid === null)) return;

      const children = await this.getProcessChildren();
      await Promise.all(waiting.map(([terminalId, tracked]) => {
        const pids = withDescendants(tracked.terminalPid, children).filter(pid => candidates.has(pid));
        return this.tryDetectAgent(terminalId, tracked, pids);
      }));
    } finally {
      this.polling = false;
    }
  }

  private async tryDetectAgent(terminalId: string, tracked: TrackedTerminal, pidsToCheck: number[]) {
    if (tracked.watcher) return;

    if (tracked.agentPid) {
      let stillActive = false;
      for (const provider of this.providers) {
        if (await provider.detect(tracked.agentPid, tracked.cwd)) {
          stillActive = true;
          break;
        }
      }
      if (!stillActive) {
        console.log(`[Kraft] Agent session file removed before watcher was ready (pid=${tracked.agentPid}) for terminal ${terminalId}`);
        tracked.detectedAgent = null;
        tracked.agentPid = null;
        this.onExited?.(terminalId);
        return;
      }
    }

    for (const provider of this.providers) {
      for (const pid of pidsToCheck) {
        try {
          const result = await provider.detect(pid, tracked.cwd);
          if (this.terminals.get(terminalId) !== tracked) return; // closed while we waited
          if (!result) continue;

          const firstDetection = tracked.detectedAgent === null;
          console.log(`[Kraft] Agent detected: ${result.displayName} (pid=${pid}) for terminal ${terminalId}`);
          tracked.detectedAgent = result.agentId;
          tracked.agentPid = pid;

          if (firstDetection) {
            this.onDetected?.(terminalId, result.agentId);
          }

          const watcher = await provider.watchSession(pid, tracked.cwd);
          if (this.terminals.get(terminalId) !== tracked) {
            watcher?.stop();
            return;
          }
          if (watcher) {
            console.log(`[Kraft] Session watcher started for ${result.displayName}`);
            tracked.watcher = watcher;

            watcher.onContextDirsChanged((dirs) => {
              console.log(`[Kraft] Context dirs changed for ${terminalId}:`, dirs);
              this.onDirsChanged?.(terminalId, dirs);
            });

            watcher.onSessionEnded(() => {
              console.log(`[Kraft] Agent session ended for terminal ${terminalId}`);
              this.handleAgentExited(terminalId, tracked);
            });

            const initialDirs = watcher.getContextDirs();
            console.log(`[Kraft] Initial context dirs for ${terminalId}:`, initialDirs);
            this.onDirsChanged?.(terminalId, initialDirs);
          } else {
            console.log(`[Kraft] Agent detected but JSONL not ready yet, will keep polling (pid=${pid})`);
          }
          return;
        } catch (e) {
          console.log(`[Kraft] Provider ${provider.id} error for pid ${pid}:`, e);
        }
      }
    }
  }

  private handleAgentExited(terminalId: string, tracked: TrackedTerminal) {
    tracked.watcher?.stop();
    tracked.watcher = null;
    tracked.detectedAgent = null;
    tracked.agentPid = null;

    this.onDirsChanged?.(terminalId, []);
    this.onExited?.(terminalId);
  }

  /** Maps each pid to the pids of its children. */
  private async getProcessChildren(): Promise<Map<number, number[]>> {
    const children = new Map<number, number[]>();
    try {
      const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,ppid='], {
        encoding: 'utf-8',
        timeout: 2000,
        maxBuffer: 4 * 1024 * 1024,
      });
      for (const line of stdout.split('\n')) {
        const [pid, ppid] = line.trim().split(/\s+/).map(Number);
        if (!pid) continue;
        const siblings = children.get(ppid);
        if (siblings) siblings.push(pid);
        else children.set(ppid, [pid]);
      }
    } catch { /* try again at the next poll */ }
    return children;
  }

  stopAll() {
    for (const [id] of this.terminals) {
      this.unregisterTerminal(id);
    }
  }
}

function withDescendants(rootPid: number, children: Map<number, number[]>): number[] {
  const all = new Set([rootPid]);
  for (const pid of all) {
    for (const child of children.get(pid) ?? []) all.add(child);
  }
  return [...all];
}
