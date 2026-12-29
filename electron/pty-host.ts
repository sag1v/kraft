// Entry of the terminal helper process. Shells run here and not in the main process,
// because Electron's main event loop is slow at the many small reads that a pty gives.
import { createPtyHost } from './pty-host-core';

const pty = require('node-pty');
const port = (process as any).parentPort;

const handle = createPtyHost(pty.spawn, (message) => port.postMessage(message));
port.on('message', (event: { data: any }) => handle(event.data));
