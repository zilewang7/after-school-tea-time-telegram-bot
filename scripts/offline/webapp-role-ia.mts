/**
 * Offline cases for Phase 1.3 Mini App role-stratified IA (Option 3A + Chat 统计
 * open to ordinary members):
 * - Home tabs: 4 concise tabs (`聊天`, `模板`, `反馈`, `工具`) for everyone
 * - Ops cockpit tabs: 4 owner-only tabs (`状态`, `统计`, `Issue 分诊`, `全局设置`)
 * - Chat tabs: all 4 tabs (`会话`, `设置`, `统计`, `反馈`/`Issue`) open to everyone,
 *   with `Issue` softened to `反馈` for ordinary group members
 * - Back-button logical parent navigation (`parentPathOf`) for `/ops/*` and `/c/*`
 *
 * Run: npx tsx scripts/offline/webapp-role-ia.mts
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import { parentPathOf, type LayerTabPaths } from '../../webapp/src/routing/back-target.ts';
import {
    HOME_PATH,
    OPS_AUDIT_PATH,
    OPS_MODEL_CATALOG_PATH,
    OPS_ROOT_PATH,
    OPS_SETTINGS_PATH,
    OPS_STATUS_PATH,
    chatTabPath,
    homeTabPath,
    opsTabPath,
} from '../../webapp/src/routing/paths.ts';
import { CHAT_TAB_LIST, HOME_TAB_LIST, OPS_TAB_LIST, visibleTabsOf } from '../../webapp/src/tabs/tab-meta.ts';

const TAB_PATHS: LayerTabPaths = {
    home: new Set(HOME_TAB_LIST.map((tab) => tab.path)),
    chat: new Set(CHAT_TAB_LIST.map((tab) => tab.path)),
    ops: new Set(OPS_TAB_LIST.map((tab) => tab.path)),
};

const results: CaseResult[] = [];

results.push(
    await runCase('HOME_TABS exposes exactly 4 concise tabs for both members and owner (no ops clutter)', () => {
        const memberTabs = visibleTabsOf(HOME_TAB_LIST, { isOwner: false, access: null }, homeTabPath);
        const ownerTabs = visibleTabsOf(HOME_TAB_LIST, { isOwner: true, access: null }, homeTabPath);

        expect(
            memberTabs.map((tab) => `${tab.id}:${tab.label}:${tab.to}`).join('|') ===
                'chats:聊天:/|templates:模板:/templates|issues:反馈:/issues|tools:工具:/tools',
            `member home tabs (got ${memberTabs.map((tab) => `${tab.id}:${tab.label}:${tab.to}`).join('|')})`
        );
        expect(
            ownerTabs.map((tab) => tab.id).join(',') === 'chats,templates,issues,tools',
            'owner home tabs stay clean 4-tab bar with ops isolated in /ops'
        );
    })
);

results.push(
    await runCase('OPS_TABS isolates all 4 owner ops views and hides them from non-owners', () => {
        const memberOps = visibleTabsOf(OPS_TAB_LIST, { isOwner: false, access: null }, opsTabPath);
        const ownerOps = visibleTabsOf(OPS_TAB_LIST, { isOwner: true, access: null }, opsTabPath);

        expect(memberOps.length === 0, `non-owners see 0 ops tabs (got ${memberOps.length})`);
        expect(
            ownerOps.map((tab) => `${tab.id}:${tab.label}:${tab.to}`).join('|') ===
                'status:状态:/ops/status|stats:统计:/ops/stats|issues:Issue 分诊:/ops/issues|settings:全局设置:/ops/settings',
            `owner ops tabs (got ${ownerOps.map((tab) => `${tab.id}:${tab.label}:${tab.to}`).join('|')})`
        );
    })
);

results.push(
    await runCase('CHAT_TABS keeps all 4 tabs including 统计 open to ordinary members and softens Issue -> 反馈', () => {
        const memberChat = visibleTabsOf(CHAT_TAB_LIST, { isOwner: false, access: 'member' }, (p) => chatTabPath(-1001, p));
        const ownerChat = visibleTabsOf(CHAT_TAB_LIST, { isOwner: true, access: 'member' }, (p) => chatTabPath(-1001, p));

        expect(
            memberChat.map((tab) => `${tab.id}:${tab.label}`).join('|') ===
                'conv:会话|settings:设置|stats:统计|issues:反馈',
            `member chat tabs keep stats and soften issues (got ${memberChat.map((tab) => `${tab.id}:${tab.label}`).join('|')})`
        );
        expect(
            ownerChat.map((tab) => `${tab.id}:${tab.label}`).join('|') ===
                'conv:会话|settings:设置|stats:统计|issues:Issue',
            `owner chat tabs keep Issue wording (got ${ownerChat.map((tab) => `${tab.id}:${tab.label}`).join('|')})`
        );
    })
);

results.push(
    await runCase('parentPathOf navigates cleanly across Home, Ops cockpit, and Chat layers', () => {
        expect(parentPathOf(HOME_PATH, TAB_PATHS) === null, 'home root hides Back');
        expect(parentPathOf('/templates', TAB_PATHS) === null, 'home tab /templates hides Back');
        expect(parentPathOf('/issues', TAB_PATHS) === null, 'home tab /issues hides Back');
        expect(parentPathOf('/tools', TAB_PATHS) === null, 'home tab /tools hides Back');
        expect(parentPathOf('/issues/42', TAB_PATHS) === '/issues', 'issue detail returns to /issues');

        expect(parentPathOf(OPS_ROOT_PATH, TAB_PATHS) === HOME_PATH, '/ops returns to /');
        expect(parentPathOf(OPS_STATUS_PATH, TAB_PATHS) === HOME_PATH, '/ops/status returns to /');
        expect(parentPathOf(OPS_SETTINGS_PATH, TAB_PATHS) === HOME_PATH, '/ops/settings returns to /');
        expect(
            parentPathOf(OPS_AUDIT_PATH, TAB_PATHS) === OPS_SETTINGS_PATH,
            `/ops/settings/audit returns to /ops/settings (got ${String(parentPathOf(OPS_AUDIT_PATH, TAB_PATHS))})`
        );
        expect(
            parentPathOf(OPS_MODEL_CATALOG_PATH, TAB_PATHS) === OPS_SETTINGS_PATH,
            `/ops/settings/model-catalog returns to /ops/settings (got ${String(parentPathOf(OPS_MODEL_CATALOG_PATH, TAB_PATHS))})`
        );

        expect(parentPathOf('/c/-1001/stats', TAB_PATHS) === HOME_PATH, 'chat tab returns to /');
        expect(
            parentPathOf('/c/-1001/settings/tools', TAB_PATHS) === '/c/-1001/settings',
            'chat drill-down returns to its chat tab'
        );
    })
);

reportResults(results);
