export interface PtySpawnOptions {
  name: string;
  cols: number;
  rows: number;
  cwd: string;
  env: Record<string, string>;
}

export type HostRequest =
  | { type: 'spawn'; key: number; file: string; args: string[]; options: PtySpawnOptions }
  | { type: 'write'; key: number; data: string }
  | { type: 'resize'; key: number; cols: number; rows: number }
  | { type: 'ack'; key: number; chars: number }
  | { type: 'kill'; key: number };

export type HostMessage =
  | { type: 'spawned'; key: number; pid: number }
  | { type: 'spawn-error'; key: number; error: string }
  | { type: 'data'; key: number; data: string }
  | { type: 'exit'; key: number; exitCode: number };

// Output that follows within this time is merged into one message
export const FLUSH_INTERVAL_MS = 4;
const MAX_BATCH_CHARS = 256 * 1024;
// Pause the program when the screen is this far behind, and resume when it caught up
export const HIGH_WATER_CHARS = 2_000_000;
export const LOW_WATER_CHARS = 500_000;

interface HostedPty {
  process: any;
  ack: (chars: number) => void;
}

export function createPtyHost(spawn: (...args: any[]) => any, post: (message: HostMessage) => void) {
  const ptys = new Map<number, HostedPty>();

  function start({ key, file, args, options }: Extract<HostRequest, { type: 'spawn' }>) {
    let child: any;
    try {
      child = spawn(file, args, options);
    } catch (e: any) {
      post({ type: 'spawn-error', key, error: e?.message ?? String(e) });
      return;
    }

    let chunks: string[] = [];
    let pendingChars = 0;
    let unackedChars = 0;
    let paused = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const flush = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      if (pendingChars === 0) return;
      const data = chunks.length === 1 ? chunks[0] : chunks.join('');
      chunks = [];
      pendingChars = 0;
      unackedChars += data.length;
      post({ type: 'data', key, data });
      if (!paused && unackedChars > HIGH_WATER_CHARS) {
        paused = true;
        child.pause();
      }
      timer = setTimeout(flush, FLUSH_INTERVAL_MS);
    };

    ptys.set(key, {
      process: child,
      ack: (chars) => {
        unackedChars = Math.max(0, unackedChars - chars);
        if (paused && unackedChars < LOW_WATER_CHARS) {
          paused = false;
          child.resume();
        }
      },
    });
    post({ type: 'spawned', key, pid: child.pid });

    child.onData((data: string) => {
      chunks.push(data);
      pendingChars += data.length;
      // The first chunk after a quiet moment goes out at once, so typing stays instant
      if (timer === null || pendingChars > MAX_BATCH_CHARS) flush();
    });
    child.onExit(({ exitCode }: { exitCode: number }) => {
      flush();
      if (timer !== null) clearTimeout(timer);
      ptys.delete(key);
      post({ type: 'exit', key, exitCode });
    });
  }

  return (request: HostRequest): void => {
    if (request.type === 'spawn') return start(request);
    const hosted = ptys.get(request.key);
    if (!hosted) return;
    try {
      if (request.type === 'write') hosted.process.write(request.data);
      else if (request.type === 'resize') hosted.process.resize(request.cols, request.rows);
      else if (request.type === 'ack') hosted.ack(request.chars);
      else hosted.process.kill();
    } catch {
      // the shell ended a moment ago, and its exit message is on the way
    }
  };
}
