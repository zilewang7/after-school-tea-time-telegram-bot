/**
 * Offline case for hourly retention cleanup: batched deletion of expired rows
 * while sparing fresh messages.
 *
 * Run: pnpm test:offline auto-save-deletion
 */
import {
    OFFLINE_CHAT_ID,
    expect,
    reportResults,
    runCase,
    setupOfflineDb,
    takeMessageId,
    type CaseResult,
    type OfflineDb,
} from './harness.mts';
import { seedMessage } from './support/seed-message.mts';

const db: OfflineDb = await setupOfflineDb();
const { Message } = db;

const cases: Array<{ name: string; body: () => Promise<void> }> = [
    {
        name: 'the hourly cleanup deletes expired rows in batches and spares fresh ones',
        body: async () => {
            const { clearExpiredData } = await import('../../src/ingest/auto-save.js');

            // More than one batch worth (CLEANUP_BATCH_SIZE is 50); seeded rows carry 1970-era dates
            const expiredIds: number[] = [];
            for (let index = 0; index < 120; index += 1) {
                expiredIds.push(await seedMessage(db));
            }
            const freshId = takeMessageId();
            await Message.create({
                chatId: OFFLINE_CHAT_ID,
                messageId: freshId,
                fromBotSelf: false,
                date: new Date(),
                userName: 'tester',
                text: 'still within the retention window',
                quoteText: null,
                file: null,
                fileMime: null,
                fileUniqueId: null,
                replyToId: null,
                chatCommand: null,
                modelParts: null,
                mediaHint: null,
                forwardOrigin: null,
                ocrText: null,
            });

            await clearExpiredData();

            const survivors = await Message.findAll({ where: { chatId: OFFLINE_CHAT_ID } });
            const survivingIds = survivors.map((row) => row.messageId);
            expect(
                survivingIds.includes(freshId),
                'a message inside the retention window is kept'
            );
            expect(
                !expiredIds.some((id) => survivingIds.includes(id)),
                `all ${expiredIds.length} expired messages are gone, batching and all`
            );
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) {
    results.push(await runCase(testCase.name, testCase.body));
}
reportResults(results);
