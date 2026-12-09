import {
    CLOUD_ENVELOPE_MAX_BYTES,
    isCloudStorageKey,
    isCloudSyncKey,
    isFiniteNumber,
    isRecord,
    toTelegramCloudKey,
    utf8ByteLength,
    type CloudStorageKey,
} from '../shared';
import type { LocalStorageOps } from './dom-helpers';
import type { HostStorage } from './types';

/** Promise facade over Telegram CloudStorage; every method resolves (never rejects) on failure. */
export interface CloudStorageAdapter {
    readonly get: (physicalKey: string) => Promise<string | null>;
    readonly set: (physicalKey: string, value: string) => Promise<boolean>;
    readonly remove: (physicalKey: string) => Promise<boolean>;
}

interface CloudEnvelope {
    readonly v: string;
    readonly t: number;
}

// Local sidecar holding the last write time so hydration can decide newer-wins
const stampKeyOf = (key: string): string => `${key}#updatedAt`;

const encodeEnvelope = (value: string, updatedAt: number): string => JSON.stringify({ v: value, t: updatedAt });

const decodeEnvelope = (raw: string | null): CloudEnvelope | null => {
    if (raw === null || raw === '') return null;
    try {
        const parsed: unknown = JSON.parse(raw);
        if (!isRecord(parsed)) return null;
        const value = parsed['v'];
        const updatedAt = parsed['t'];
        return typeof value === 'string' && isFiniteNumber(updatedAt) ? { v: value, t: updatedAt } : null;
    } catch {
        return null;
    }
};

/**
 * Two-layer preference storage (design §4.1 #10, §4.3):
 * localStorage keeps the plain value under the logical `kob:v2:*` key for synchronous first paint;
 * whitelisted keys also sync to CloudStorage as `{ v, t }` under a Telegram-safe physical key.
 * `cloud === null` (browser / TG < 6.9) degrades to local-only.
 */
export const createHostStorage = (
    local: LocalStorageOps,
    cloud: CloudStorageAdapter | null,
    now: () => number = Date.now
): HostStorage => {
    const readStamp = (key: string): number => {
        const stamp = Number(local.read(stampKeyOf(key)));
        return Number.isFinite(stamp) ? stamp : 0;
    };

    const writeLocalWithStamp = (key: string, value: string, updatedAt: number): boolean =>
        local.write(key, value) && local.write(stampKeyOf(key), String(updatedAt));

    const readCloud = async (key: CloudStorageKey): Promise<string | null> => {
        if (!isCloudStorageKey(key)) return null;
        if (cloud === null || !isCloudSyncKey(key)) return local.read(key);

        const physicalKey = toTelegramCloudKey(key);
        const remote = decodeEnvelope(await cloud.get(physicalKey));
        // Read local after the await so a write made meanwhile is never clobbered by an older cloud copy
        const localValue = local.read(key);
        const localStamp = readStamp(key);
        if (remote !== null && (localValue === null || remote.t > localStamp)) {
            writeLocalWithStamp(key, remote.v, remote.t);
            return remote.v;
        }
        // Local edit is newer than the cloud copy (e.g. an earlier cloud write failed): push it back
        if (localValue !== null && localStamp > (remote?.t ?? 0)) {
            void cloud.set(physicalKey, encodeEnvelope(localValue, localStamp));
        }
        return localValue;
    };

    const writeCloud = async (key: CloudStorageKey, value: string): Promise<boolean> => {
        if (!isCloudStorageKey(key)) return false;
        const updatedAt = now();
        const envelope = encodeEnvelope(value, updatedAt);
        if (utf8ByteLength(envelope) > CLOUD_ENVELOPE_MAX_BYTES) return false;
        const localSaved = writeLocalWithStamp(key, value, updatedAt);
        if (cloud === null || !isCloudSyncKey(key)) return localSaved;
        return cloud.set(toTelegramCloudKey(key), envelope);
    };

    const removeCloud = async (key: CloudStorageKey): Promise<boolean> => {
        if (!isCloudStorageKey(key)) return false;
        const localRemoved = local.remove(key);
        local.remove(stampKeyOf(key));
        if (cloud === null || !isCloudSyncKey(key)) return localRemoved;
        return cloud.remove(toTelegramCloudKey(key));
    };

    return {
        readLocal: (key) => local.read(key),
        writeLocal: (key, value) => {
            local.write(key, value);
        },
        removeLocal: (key) => {
            local.remove(key);
        },
        readCloud,
        writeCloud,
        removeCloud,
    };
};
