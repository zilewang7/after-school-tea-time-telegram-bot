/**
 * Whether `docker stop` (and so a restart or a recreate) reaches the bot.
 *
 * Supports both process trees so pre-upgrade checks on the legacy pm2
 * container and steady-state checks on the direct-node runtime image both work:
 * - Direct node (Decision 1A): PID 1 is docker-init/tini with `node dist/index.js`
 *   as its direct child, or `node dist/index.js` is PID 1 itself.
 * - Legacy pm2: PID 1 is docker-init/tini with `pm2-runtime` as its direct
 *   child, or `pm2-runtime` is PID 1 itself.
 *
 * When a shell sits in between or is PID 1 itself, SIGTERM is dropped and
 * docker hits SIGKILL after the grace period, skipping graceful shutdown and
 * SQLite WAL checkpointing.
 */
import { spawnSync } from 'node:child_process';
import { PRODUCTION_CONTAINER } from '../lib/production.mts';

export interface ContainerProcess {
    pid: number;
    parentPid: number;
    command: string;
}

export const parseProcessList = (stdout: string): ContainerProcess[] =>
    stdout
        .split('\n')
        .map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
        .flatMap((match) =>
            match === null
                ? []
                : [{ pid: Number(match[1]), parentPid: Number(match[2]), command: (match[3] ?? '').trim() }]
        );

const readContainerProcesses = (): ContainerProcess[] => {
    const listed = spawnSync('docker', ['exec', PRODUCTION_CONTAINER, 'ps', '-o', 'pid,ppid,args'], { encoding: 'utf8' });
    if (listed.status !== 0) return [];
    return parseProcessList(listed.stdout);
};

// BusyBox `ps -o args` prefixes `{comm}` when a thread renames itself
// (Node 26 sets PR_SET_NAME to `node-MainThread` on Alpine).
const stripBusyBoxComm = (command: string): string => command.trim().replace(/^\{[^}]+\}\s+/, '');

const isInit = (command: string): boolean => /^(?:\S*\/)?(docker-init|tini)(?:\s|$)/.test(stripBusyBoxComm(command));

const isPm2Runtime = (command: string): boolean => !isInit(command) && command.includes('pm2-runtime');

const isBotNodeProcess = (command: string): boolean => {
    const normalized = stripBusyBoxComm(command);
    return (
        /^(?:\S*\/)?node(?:\s|$)/.test(normalized)
        && /(^|\s|\/)dist\/index\.js(?:\s|$)/.test(normalized)
        && !normalized.includes('pm2-runtime')
    );
};

/** undefined when a stop reaches the bot; otherwise what stands in the way */
export const stopSignalProblem = (processes: readonly ContainerProcess[] = readContainerProcesses()): string | undefined => {
    const first = processes.find((proc) => proc.pid === 1);
    if (first === undefined) return 'the process list of the container could not be read';

    // Legacy pm2 runs `node dist/index.js` as a child of `pm2-runtime`, so
    // check `pm2-runtime` first when present before falling back to direct node.
    const pm2 = processes.find((proc) => isPm2Runtime(proc.command));
    const bot = processes.find((proc) => isBotNodeProcess(proc.command));
    const receiver = pm2 ?? bot;
    const receiverName = pm2 !== undefined ? 'pm2' : 'the bot';

    if (receiver === undefined) return 'the process list of the container could not be read';
    if (receiver.pid === 1) return undefined;
    if (receiver.parentPid === 1 && isInit(first.command)) return undefined;

    if (isInit(first.command)) {
        const parent = processes.find((proc) => proc.pid === receiver.parentPid);
        const parentLabel = parent !== undefined ? `\`${parent.command}\` (PID ${parent.pid})` : `PID ${receiver.parentPid}`;
        return `${parentLabel} sits between \`${first.command}\` and ${receiverName}, which may block SIGTERM`;
    }
    return `PID 1 is \`${first.command}\`, which does not pass the signal on to ${receiverName}`;
};
