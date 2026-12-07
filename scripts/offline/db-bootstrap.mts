/**
 * Offline cases for explicit database bootstrap (src/db/bootstrap.ts):
 * - importing src/db/index.ts has no SQLite I/O side effect
 * - initDatabase() is an idempotent singleton that registers all 29 DTOs
 *   (including JailbreakSessionRecord, NotepadEntry, ScheduledTask) and creates their tables
 * - extracted message-store and bot-response-queries work through the barrel
 *
 * Run: npx tsx scripts/offline/db-bootstrap.mts
 */
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';

const dbPath = process.env.DB_PATH ?? '';
const results: CaseResult[] = [];

results.push(
    await runCase('importing src/db/index.ts does not create or open the sqlite file', async () => {
        expect(dbPath !== '', 'harness set DB_PATH');
        expect(!existsSync(dbPath), 'database file does not exist before import');

        const dbIndex = await import('../../src/db/index.js');
        await new Promise((resolve) => setTimeout(resolve, 25));

        expect(typeof dbIndex.initDatabase === 'function', 'initDatabase is exported from db/index');
        expect(typeof dbIndex.closeDatabase === 'function', 'closeDatabase is exported from db/index');
        expect(!existsSync(dbPath), 'importing db/index.ts did not create the database file');
    }),
);

results.push(
    await runCase('initDatabase is idempotent and registers all 29 DTO models including jailbreak_sessions', async () => {
        mkdirSync(dirname(dbPath), { recursive: true });
        const dbIndex = await import('../../src/db/index.js');
        const { sequelize } = await import('../../src/db/config.js');

        const first = dbIndex.initDatabase();
        const second = dbIndex.initDatabase();
        expect(first === second, 'concurrent initDatabase() calls share one promise');
        await first;

        const third = dbIndex.initDatabase();
        expect(third === first, 'repeated initDatabase() calls return the settled singleton');
        await third;

        expect(existsSync(dbPath), 'initDatabase() created the database file');
        expect(sequelize.models.size === 29, `expected 29 registered models, got ${sequelize.models.size}`);
        expect(
            sequelize.models.get('JailbreakSessionRecord') !== undefined,
            'JailbreakSessionRecord DTO is registered before sync',
        );

        const count = await dbIndex.JailbreakSessionRecord.count();
        expect(count === 0, 'jailbreak_sessions table is immediately queryable after initDatabase()');
    }),
);

results.push(
    await runCase('extracted message-store and bot-response queries keep full behavior via db/index', async () => {
        const dbIndex = await import('../../src/db/index.js');
        const chatId = -1005550001;

        await dbIndex.saveMessage({
            chatId,
            messageId: 10,
            userId: 101,
            date: new Date('2026-12-03T00:00:00Z'),
            userName: 'tester',
            message: 'initial prompt',
        });
        const saved = await dbIndex.getMessage(chatId, 10);
        expect(saved?.text === 'initial prompt', 'saveMessage + getMessage round-trip');

        await dbIndex.rewriteMessageText(chatId, 10, 'rewritten prompt');
        const rewritten = await dbIndex.getMessage(chatId, 10);
        expect(rewritten?.text === 'rewritten prompt', 'rewriteMessageText updates stored text');

        const created = await dbIndex.createBotResponse(chatId, 11, 10, { model: 'gemini-test', hasImage: false });
        expect(created.buttonState === dbIndex.ButtonState.PROCESSING, 'createBotResponse starts in PROCESSING');

        const processing = await dbIndex.findProcessingResponses();
        expect(processing.some((row) => row.chatId === chatId && row.messageId === 11), 'findProcessingResponses finds it');

        const foundDirect = await dbIndex.findBotResponseByMessageId(chatId, 11);
        expect(foundDirect?.messageId === 11, 'findBotResponseByMessageId finds by first message id');

        const updated = await dbIndex.updateBotResponseButtonState(chatId, 11, dbIndex.ButtonState.NONE);
        expect(updated, 'updateBotResponseButtonState returns true for existing row');

        const loaded = await dbIndex.getBotResponse(chatId, 11);
        expect(loaded?.buttonState === dbIndex.ButtonState.NONE, 'buttonState persisted');

        const missing = await dbIndex.updateBotResponseButtonState(chatId, 9999, dbIndex.ButtonState.NONE);
        expect(!missing, 'updateBotResponseButtonState returns false for missing row');
    }),
);

reportResults(results);
