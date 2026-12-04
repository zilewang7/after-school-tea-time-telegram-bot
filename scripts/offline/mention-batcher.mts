/**
 * Offline case for the mention batcher debounce window: forwarded bursts,
 * typed paste bursts, media+text extensions, per-user private isolation, and
 * per-context group batching.
 *
 * Run: pnpm test:offline mention-batcher
 */
import { Context } from 'grammy';
import type { Update } from 'grammy/types';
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
import { BOT_ME, createUnusedApi } from './fake-telegram.mts';
import { idsOf, seedMessage as seedMessageWithDb, type SeedMessageOptions } from './support/seed-message.mts';

const db: OfflineDb = await setupOfflineDb();
const { queries } = db;
const seedMessage = (options?: SeedMessageOptions): Promise<number> => seedMessageWithDb(db, options);

const unusedApi = createUnusedApi();
let nextUpdateId = 1;

const cases: Array<{ name: string; body: () => Promise<void> }> = [
    {
        name: 'mention batcher merges a burst into one trigger',
        body: async () => {
            // Short sliding window so the case runs in milliseconds; the module
            // reads it per call, so setting it here (post-import) works.
            process.env.MENTION_BATCH_WINDOW_MS = '100';
            const { submitToMentionBatch } = await import('../../src/reply/mention-batcher.js');
            type BatcherCtx = Parameters<typeof submitToMentionBatch>[0];

            const fakeCtx = (fields: {
                messageId: number;
                userId?: number;
                forward?: boolean;
                photo?: boolean;
                /** Group chats batch by context instead of by sender */
                group?: boolean;
            }): BatcherCtx => {
                const chat = fields.group
                    ? { id: OFFLINE_CHAT_ID, type: 'supergroup' as const, title: '测试群' }
                    : { id: OFFLINE_CHAT_ID, type: 'private' as const, first_name: 'T' };
                const update: Update = {
                    update_id: (nextUpdateId += 1),
                    message: {
                        message_id: fields.messageId,
                        date: 0,
                        chat,
                        from: { id: fields.userId ?? 500, is_bot: false, first_name: 'T' },
                        ...(fields.forward
                            ? {
                                forward_origin: {
                                    type: 'hidden_user' as const,
                                    date: 0,
                                    sender_user_name: 'T',
                                },
                            }
                            : {}),
                        ...(fields.photo
                            ? {
                                photo: [
                                    {
                                        file_id: `offline-photo-${fields.messageId}`,
                                        file_unique_id: `offline-photo-unique-${fields.messageId}`,
                                        width: 100,
                                        height: 100,
                                    },
                                ],
                            }
                            : {}),
                    },
                };
                return new Context(update, unusedApi, BOT_ME);
            };

            interface FlushRecord {
                anchorId: number;
                earlierIds: number[];
            }
            const flushes: FlushRecord[] = [];
            const record = (anchorCtx: BatcherCtx, earlierIds: number[]): Promise<void> => {
                flushes.push({
                    anchorId: anchorCtx.message?.message_id ?? -1,
                    earlierIds,
                });
                return Promise.resolve();
            };
            const settle = (): Promise<void> =>
                new Promise((resolve) => setTimeout(resolve, 250));

            // 1. A forwarded burst collapses into one flush anchored on the last
            const f1 = takeMessageId();
            const f2 = takeMessageId();
            const f3 = takeMessageId();
            submitToMentionBatch(fakeCtx({ messageId: f1, forward: true }), { onFlush: record });
            submitToMentionBatch(fakeCtx({ messageId: f2, forward: true }), { onFlush: record });
            submitToMentionBatch(fakeCtx({ messageId: f3, forward: true }), { onFlush: record });
            expect(flushes.length === 0, 'the window holds the burst back');
            await settle();
            expect(flushes.length === 1, 'the burst flushes exactly once');
            expect(flushes[0]?.anchorId === f3, 'the newest message is the anchor');
            expect(
                JSON.stringify(flushes[0]?.earlierIds) === JSON.stringify([f1, f2]),
                'the earlier members ride along, oldest first'
            );

            // …and linking them onto the anchor merges the burst into one context
            const m1 = await seedMessage({ text: '转发一' });
            const m2 = await seedMessage({ text: '转发二' });
            const anchor = await seedMessage({ text: '转发三' });
            await queries.saveMessageLinks(OFFLINE_CHAT_ID, anchor, [m1, m2]);
            const history = await queries.getRepliesHistory(OFFLINE_CHAT_ID, anchor, {
                excludeSelf: false,
            });
            expect(
                JSON.stringify(idsOf(history)) === JSON.stringify([m1, m2, anchor]),
                'the linked burst assembles chronologically with no reply relation'
            );

            // 2. A typed burst merges too: a long paste split by the client at
            //    4096 characters arrives as a run of plain text messages
            flushes.length = 0;
            const t1 = takeMessageId();
            const t2 = takeMessageId();
            const t3 = takeMessageId();
            submitToMentionBatch(fakeCtx({ messageId: t1 }), { onFlush: record });
            submitToMentionBatch(fakeCtx({ messageId: t2 }), { onFlush: record });
            submitToMentionBatch(fakeCtx({ messageId: t3 }), { onFlush: record });
            expect(flushes.length === 0, 'the window holds a typed burst back');
            await settle();
            expect(flushes.length === 1, 'the typed burst flushes exactly once');
            expect(flushes[0]?.anchorId === t3, 'the newest chunk is the anchor');
            expect(
                JSON.stringify(flushes[0]?.earlierIds) === JSON.stringify([t1, t2]),
                'the earlier chunks ride along, oldest first'
            );

            // 3. A typed message extends an open window instead of closing it
            flushes.length = 0;
            const media = takeMessageId();
            const question = takeMessageId();
            submitToMentionBatch(fakeCtx({ messageId: media, photo: true }), { onFlush: record });
            expect(flushes.length === 0, 'a lone media message opens a window');
            submitToMentionBatch(fakeCtx({ messageId: question }), { onFlush: record });
            expect(flushes.length === 0, 'the typed follow-up extends the same window');
            await settle();
            expect(
                flushes.length === 1 && flushes[0]?.anchorId === question,
                'the burst flushes once with the typed message as the anchor'
            );
            expect(
                JSON.stringify(flushes[0]?.earlierIds) === JSON.stringify([media]),
                'with the media message as the earlier member'
            );

            // 4. Different users never share a window
            flushes.length = 0;
            const alice = takeMessageId();
            const bob = takeMessageId();
            submitToMentionBatch(fakeCtx({ messageId: alice, forward: true, userId: 501 }), { onFlush: record });
            submitToMentionBatch(fakeCtx({ messageId: bob, forward: true, userId: 502 }), { onFlush: record });
            await settle();
            expect(flushes.length === 2, 'two users get two separate flushes');
            expect(
                flushes.every((flush) => flush.earlierIds.length === 0),
                'neither batch absorbed the other user'
            );

            // 5. Group: two people triggering in the same context merge into one
            flushes.length = 0;
            const a1 = takeMessageId();
            const a2 = takeMessageId();
            const contextOfTree = takeMessageId();
            submitToMentionBatch(fakeCtx({ messageId: a1, userId: 501, group: true }), {
                contextKey: contextOfTree,
                onFlush: record,
            });
            submitToMentionBatch(fakeCtx({ messageId: a2, userId: 502, group: true }), {
                contextKey: contextOfTree,
                onFlush: record,
            });
            await settle();
            expect(
                flushes.length === 1,
                `two triggers in one context merge into a single reply (got ${flushes.length})`
            );
            expect(flushes[0]?.anchorId === a2, 'the newest one is the anchor');
            expect(
                JSON.stringify(flushes[0]?.earlierIds) === JSON.stringify([a1]),
                'the first member rides along'
            );

            // 6. Group: a trigger of another context is its own reply
            flushes.length = 0;
            const other1 = takeMessageId();
            const other2 = takeMessageId();
            submitToMentionBatch(fakeCtx({ messageId: other1, userId: 501, group: true }), {
                contextKey: takeMessageId(),
                onFlush: record,
            });
            submitToMentionBatch(fakeCtx({ messageId: other2, userId: 502, group: true }), {
                contextKey: takeMessageId(),
                onFlush: record,
            });
            await settle();
            expect(flushes.length === 2, 'different contexts stay separate replies');

            // 7. Group: a lone typed trigger still waits out the window
            flushes.length = 0;
            const lone = takeMessageId();
            submitToMentionBatch(fakeCtx({ messageId: lone, group: true }), {
                contextKey: takeMessageId(),
                onFlush: record,
            });
            expect(flushes.length === 0, 'a group trigger waits for a possible second one');
            await settle();
            expect(
                flushes.length === 1 && flushes[0]?.anchorId === lone,
                'and then replies on its own'
            );

            // 8. A lone private message replies too, one window later
            flushes.length = 0;
            const solo = takeMessageId();
            submitToMentionBatch(fakeCtx({ messageId: solo }), { onFlush: record });
            expect(flushes.length === 0, 'a lone private message opens a window');
            await settle();
            expect(
                flushes.length === 1 && flushes[0]?.anchorId === solo,
                'and then replies on its own'
            );
            expect(flushes[0]?.earlierIds.length === 0, 'with no batch members');
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) {
    results.push(await runCase(testCase.name, testCase.body));
}
reportResults(results);
