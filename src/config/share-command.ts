import { envFlag } from './env-flag.js';

/** Share commands switch: on unless SHARE_COMMAND / SHARE_ENABLED is off or there is no public URL */
export const shareCommandEnabled = (): boolean =>
    envFlag('SHARE_COMMAND', true)
    && envFlag('SHARE_ENABLED', true)
    && (process.env.WEBAPP_PUBLIC_URL ?? '').trim() !== '';
