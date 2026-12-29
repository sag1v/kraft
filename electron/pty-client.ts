import * as path from 'path';
import { utilityProcess } from 'electron';
import type { UtilityProcess } from 'electron';
import type { HostMessage, HostRequest, PtySpawnOptions } from './pty-host-core';

export interface PtyProcess {
  pid: number;
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  /** Tells the host how much output the screen has processed. */
  ack: (chars: number) => void;
  kill: () => void;
}

interface Client {
  resolve: (pty: PtyProcess) => void;
  reject: (error: Error) => void;
  onData: (data: string) => void;
  onExit: (exitCode: number) => void;
}

let host: UtilityProcess | null = null;
let nextKey = 0;
const clients = new Map<number, Client>();

/** Starts the terminal helper process. Call it early, so the first terminal does not wait for it. */
export function startPtyHost(): UtilityProcess {
  if (host) return host;
  const started = utilityProcess.fork(path.join(__dirname, 'pty-host.js'), [], { serviceName: 'Kraft Terminals' });
  host = started;
  started.on('message', onMessage);
  started.on('exit', () => {
    if (host !== started) return;
    // The shells ended with their host. The next terminal starts a new one.
    host = null;
    const lost = [...clients.values()];
    clients.clear();
    for (const client of lost) {
      client.reject(new Error('Terminal process ended'));
      client.onExit(1);
    }
  });
  return started;
}

function onMessage(message: HostMessage): void {
  const { key } = message;
  const client = clients.get(key);
  if (!client) return;
  if (message.type === 'data') {
    client.onData(message.data);
  } else if (message.type === 'spawned') {
    client.resolve({
      pid: message.pid,
      write: (data) => post({ type: 'write', key, data }),
      resize: (cols, rows) => post({ type: 'resize', key, cols, rows }),
      ack: (chars) => post({ type: 'ack', key, chars }),
      kill: () => post({ type: 'kill', key }),
    });
  } else {
    clients.delete(key);
    if (message.type === 'exit') client.onExit(message.exitCode);
    else client.reject(new Error(message.error));
  }
}

function post(request: HostRequest): void {
  // After a crash the old keys mean nothing to a new host, which ignores them
  host?.postMessage(request);
}

export function spawnPty(
  file: string,
  args: string[],
  options: PtySpawnOptions,
  handlers: Pick<Client, 'onData' | 'onExit'>,
): Promise<PtyProcess> {
  return new Promise((resolve, reject) => {
    startPtyHost();
    const key = ++nextKey;
    clients.set(key, { resolve, reject, ...handlers });
    post({ type: 'spawn', key, file, args, options });
  });
}
