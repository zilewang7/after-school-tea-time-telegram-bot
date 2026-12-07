/**
 * Offline DOM/webapp cases for notepad formatting and navigation helpers:
 * - `auditScopeLabel` renders `notepad:<chatId>` as `<chat> · 小本本`
 * - `auditKeyLabel` and `formatAuditValue` render notepad audit actions and snapshots
 * - `parentPathOf` routes `/c/:chatId/notepad` back to `/c/:chatId/settings`
 *
 * Run: npx tsx scripts/offline/webapp-notepad.mts
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import { auditKeyLabel, auditScopeLabel, formatAuditValue } from '../../webapp/src/format.ts';
import { parentPathOf } from '../../webapp/src/routing/back-target.ts';
import type { ChatSummary } from '../../webapp/src/api';

const SAMPLE_CHAT: ChatSummary = {
    chatId: -1001000000904,
    type: 'supergroup',
    title: 'Notepad Group',
    username: 'notepad_grp',
    access: 'member',
    model: null,
    modelSource: 'global',
    paused: false,
    settingsLocked: false,
    openIssues: 0,
    lastActivityAt: '2026-12-07T00:00:00.000Z',
};

const results: CaseResult[] = [];

results.push(
    await runCase('webapp audit formatting handles notepad scope, keys, snapshots, and readOnly flag', () => {
        expect(
            auditScopeLabel(`notepad:${SAMPLE_CHAT.chatId}`, [SAMPLE_CHAT]) ===
                'Notepad Group @notepad_grp · 小本本',
            'auditScopeLabel formats known notepad chat'
        );
        expect(
            auditScopeLabel('notepad:-999', [SAMPLE_CHAT]) === 'notepad:-999 · 小本本',
            'auditScopeLabel falls back gracefully for unknown chat'
        );
        expect(auditKeyLabel('notepad_upsert') === '小本本写入', 'notepad_upsert label');
        expect(auditKeyLabel('notepad_delete') === '删除小本本', 'notepad_delete label');
        expect(auditKeyLabel('notepad_clear') === '清空小本本', 'notepad_clear label');
        expect(auditKeyLabel('notepad_restore') === '恢复小本本', 'notepad_restore label');
        expect(auditKeyLabel('notepadReadOnly') === '小本本只读', 'notepadReadOnly label');
        expect(formatAuditValue('notepadReadOnly', 'true') === '开', 'notepadReadOnly true -> 开');
        expect(formatAuditValue('notepadReadOnly', 'false') === '关', 'notepadReadOnly false -> 关');

        const snapshot = JSON.stringify({
            key: 'group-rule',
            title: '聚餐约定',
            content: '每周六吃烤肉',
            tags: ['聚餐'],
            pinned: true,
            source: 'user',
            expiresAt: null,
        });
        const formatted = formatAuditValue('notepad_delete', snapshot);
        expect(
            formatted.includes('[group-rule] 聚餐约定 [置顶]') && formatted.includes('每周六吃烤肉'),
            `formatAuditValue formats entry snapshot (${formatted})`
        );

        const clearSummary = formatAuditValue('notepad_clear', JSON.stringify({ count: 2, keys: ['a', 'b'] }));
        expect(clearSummary === '共 2 条：a、b', `formatAuditValue formats clear summary (${clearSummary})`);
    })
);

results.push(
    await runCase('back navigation returns from /c/:chatId/notepad to /c/:chatId/settings', () => {
        const parent = parentPathOf('/c/-1001000000904/notepad', {
            home: new Set(['', 'templates', 'issues', 'tools']),
            chat: new Set(['conv', 'settings', 'stats', 'issues']),
        });
        expect(parent === '/c/-1001000000904/settings', `back target is chat settings (got ${parent})`);
    })
);

reportResults(results);
