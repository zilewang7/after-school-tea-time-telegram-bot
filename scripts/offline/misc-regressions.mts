/**
 * Miscellaneous offline regression cases: MIME canonicalization, sender gate
 * filtering, and SQLite busy-retry handling.
 *
 * Run: pnpm test:offline misc-regressions
 */
import type { User } from 'grammy/types';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';

// Set before importing the gate: it snapshots the env at module load
process.env.IGNORED_SENDER_IDS = '424242';
const { shouldIgnoreSender } = await import('../../src/config/sender-gate.js');

const asUser = (fields: { id: number; is_bot: boolean; username?: string }): User => ({
    first_name: fields.username ?? `user-${fields.id}`,
    ...fields,
});

const cases: Array<{ name: string; body: () => Promise<void> }> = [
    {
        name: 'a .wav document Telegram marks audio/vnd.wave is still feedable',
        body: async () => {
            const { isGeminiSupportedMimeType, normalizeMimeType } = await import(
                '../../src/ai/supported-mime.js'
            );
            // Telegram writes the IANA spelling on .wav documents; without the
            // alias the file was dropped as unsupported and the model saw only
            // "file type not supported"
            expect(normalizeMimeType('audio/vnd.wave') === 'audio/wav', 'the IANA spelling is canonicalized');
            expect(isGeminiSupportedMimeType('audio/vnd.wave'), 'so a .wav document is not dropped');
            expect(!isGeminiSupportedMimeType('application/zip'), 'an archive is still dropped');
        },
    },
    {
        name: 'sender gate silences bots but not people',
        body: async () => {
            expect(
                !shouldIgnoreSender(asUser({ id: 111, is_bot: false })),
                'a normal user is answered'
            );
            expect(
                shouldIgnoreSender(asUser({ id: 987598712, is_bot: true, username: 'butanediol_bot' })),
                'another bot is ignored'
            );
            expect(
                !shouldIgnoreSender(asUser({ id: 1087968824, is_bot: true, username: 'GroupAnonymousBot' })),
                'an anonymous admin is still answered'
            );
            expect(
                shouldIgnoreSender(asUser({ id: 424242, is_bot: false })),
                'IGNORED_SENDER_IDS covers userbots that report is_bot: false'
            );
            expect(!shouldIgnoreSender(undefined), 'an update without a sender is left alone');
        },
    },
    {
        // A dropped ingest write is unrecoverable — the row is the only record
        // that the message ever existed — so the write is retried on a lock.
        name: 'a write that lost the lock race is retried instead of dropped',
        body: async () => {
            const { withBusyRetry } = await import('../../src/db/busy-retry.js');

            let attempts = 0;
            const outcome = await withBusyRetry(async () => {
                attempts += 1;
                if (attempts < 3) throw new Error('SQLITE_BUSY: database is locked');
                return 'stored';
            }, 'offline probe');
            expect(
                outcome === 'stored' && attempts === 3,
                `a busy write is retried until it lands (attempts: ${attempts})`
            );

            // What sequelize actually throws: a TimeoutError wrapping the cause
            let wrappedAttempts = 0;
            await withBusyRetry(async () => {
                wrappedAttempts += 1;
                if (wrappedAttempts < 2) {
                    throw new Error('SequelizeTimeoutError', {
                        cause: new Error('SQLITE_BUSY: database is locked'),
                    });
                }
                return null;
            }, 'offline probe');
            expect(wrappedAttempts === 2, 'SQLITE_BUSY wrapped as a cause is recognized too');

            let unrelatedAttempts = 0;
            const threw = await withBusyRetry(async () => {
                unrelatedAttempts += 1;
                throw new Error('NOT NULL constraint failed');
            }, 'offline probe').then(() => false, () => true);
            expect(
                threw && unrelatedAttempts === 1,
                'an unrelated error is thrown straight through, not retried'
            );
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) {
    results.push(await runCase(testCase.name, testCase.body));
}
reportResults(results);
