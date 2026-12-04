/**
 * Offline cases for the panel's launch route memory: only a real Telegram Mini
 * App (non-empty initData) opens on the route the reader last visited; a
 * browser tab (web login or a public page, both with an empty initData) always
 * starts where it was asked to and never takes over the remembered route.
 * Also the conversation deep link's landing (panel conversation deep links):
 * member / observer / unavailable open the conversation tree, `none` the
 * no-access page.
 *
 * Run: npx tsx scripts/offline/webapp-launch.mts
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import type { TelegramWebApp } from '../../webapp/src/telegram.js';
import type { StartTarget, StartTargetAccess } from '../../webapp/src/api/index.js';
import {
    conversationPath,
    isSsrRedirectPath,
    NO_ACCESS_PATH,
    replyPath,
    replyWidgetFocusPath,
} from '../../webapp/src/routing/paths.js';

const store = new Map<string, string>();

// launch.ts reads window.location and localStorage lazily, so a minimal stand-in
// installed before the dynamic import is enough
Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
        location: { pathname: '/' },
        localStorage: {
            getItem: (key: string): string | null => store.get(key) ?? null,
            setItem: (key: string, value: string): void => {
                store.set(key, value);
            },
            removeItem: (key: string): void => {
                store.delete(key);
            },
        },
    },
});

const { captureLaunchState, launchRouteOf } = await import('../../webapp/src/launch.js');

type FakeWebApp = Pick<TelegramWebApp, 'initData' | 'initDataUnsafe'>;

const CONVERSATION_CHAT_ID = -1001234567890;
const CONVERSATION_ROOT_ID = 4101;

/** A `c<chatId>_<rootId>` deep link's target, as /api/me would answer it */
const conversationTarget = (access: StartTargetAccess): StartTarget => ({
    kind: 'conversation',
    chatId: CONVERSATION_CHAT_ID,
    rootId: CONVERSATION_ROOT_ID,
    access,
});

const doNothing = (): void => {};

/** A full SDK stand-in: launch.ts reads only initData, the rest is inert */
const fakeWebApp = (fields: FakeWebApp): TelegramWebApp => ({
    ...fields,
    themeParams: {},
    colorScheme: 'light',
    version: '8.0',
    isVersionAtLeast: () => true,
    ready: doNothing,
    expand: doNothing,
    close: doNothing,
    setHeaderColor: doNothing,
    setBackgroundColor: doNothing,
    showConfirm: doNothing,
    enableClosingConfirmation: doNothing,
    disableClosingConfirmation: doNothing,
    enableVerticalSwipes: doNothing,
    disableVerticalSwipes: doNothing,
    BackButton: { show: doNothing, hide: doNothing, onClick: doNothing, offClick: doNothing },
    MainButton: {
        setText: doNothing,
        show: doNothing,
        hide: doNothing,
        enable: doNothing,
        disable: doNothing,
        showProgress: doNothing,
        hideProgress: doNothing,
        onClick: doNothing,
        offClick: doNothing,
    },
    HapticFeedback: { notificationOccurred: doNothing },
    openTelegramLink: doNothing,
    openLink: doNothing,
    onEvent: doNothing,
    offEvent: doNothing,
});

const results: CaseResult[] = [];

results.push(
    await runCase('the Telegram Mini App opens on the route it remembered', async () => {
        store.clear();
        store.set('lastRoute', '/c/123/conv');
        const launch = captureLaunchState(
            fakeWebApp({
                initData: 'query_id=AA&auth_date=1&hash=deadbeef',
                initDataUnsafe: {},
            })
        );
        expect(launch.insideTelegram === true, 'a non-empty initData means the Mini App');
        expect(launch.savedRoute === '/c/123/conv', `the route is remembered (got ${launch.savedRoute})`);
        expect(
            launchRouteOf(launch, null) === '/c/123/conv',
            'with no start_param the launch lands on it'
        );
    })
);

results.push(
    await runCase('a browser tab never restores the remembered route', async () => {
        store.clear();
        store.set('lastRoute', '/c/123/conv');
        const launch = captureLaunchState(fakeWebApp({ initData: '', initDataUnsafe: {} }));
        expect(launch.insideTelegram === false, 'an empty initData means the browser');
        expect(launch.savedRoute === null, 'the remembered route is not restored');
        expect(launchRouteOf(launch, null) === null, 'the browser opens where it was asked to');
    })
);

results.push(
    await runCase('a start_param still wins over the remembered route', async () => {
        store.clear();
        store.set('lastRoute', '/c/123/conv');
        const launch = captureLaunchState(
            fakeWebApp({
                initData: 'query_id=AA&auth_date=1&hash=deadbeef',
                initDataUnsafe: { start_param: 'slytoken' },
            })
        );
        expect(launch.savedRoute === '/c/123/conv', 'the route is still read inside the Mini App');
        expect(
            launchRouteOf(launch, null) === null,
            'a start_param decides on its own: the remembered route is no fallback'
        );
        expect(
            launchRouteOf(launch, { kind: 'share', token: 'lytoken' }) === '/s/lytoken?from=miniapp',
            'a non-member share target redirects to the SSR snapshot with from=miniapp'
        );
        expect(isSsrRedirectPath('/s/lytoken?from=miniapp'), '/s/... is recognized as an SSR redirect');
        expect(
            launchRouteOf(launch, { kind: 'thinking', token: 'thinktok' }) === '/t/thinktok',
            'a thinking target redirects to the SSR fast page'
        );
        expect(isSsrRedirectPath('/t/thinktok'), '/t/... is recognized as an SSR redirect');
        expect(
            launchRouteOf(launch, {
                kind: 'reply',
                chatId: CONVERSATION_CHAT_ID,
                firstMessageId: 901,
                access: 'member',
                focusWidget: true,
            }) === replyWidgetFocusPath(CONVERSATION_CHAT_ID, 901),
            'a reply target with focusWidget lands on the widget-focused reply route'
        );
        expect(
            launchRouteOf(launch, {
                kind: 'reply',
                chatId: CONVERSATION_CHAT_ID,
                firstMessageId: 901,
                access: 'member',
            }) === replyPath(CONVERSATION_CHAT_ID, 901),
            'a plain reply target lands on the reply route'
        );
    })
);

results.push(
    await runCase('a conversation start_target lands on its conversation tree', async () => {
        store.clear();
        const launch = captureLaunchState(
            fakeWebApp({
                initData: 'query_id=AA&auth_date=1&hash=deadbeef',
                initDataUnsafe: { start_param: `c${CONVERSATION_CHAT_ID}_${CONVERSATION_ROOT_ID}` },
            })
        );
        const expected = conversationPath(CONVERSATION_CHAT_ID, CONVERSATION_ROOT_ID);
        expect(expected === `/c/${CONVERSATION_CHAT_ID}/conv/${CONVERSATION_ROOT_ID}`, `the path (got ${expected})`);
        const accesses: StartTargetAccess[] = ['member', 'observer', 'unavailable'];
        for (const access of accesses) {
            const route = launchRouteOf(launch, conversationTarget(access));
            expect(route === expected, `access ${access} opens the conversation (got ${route})`);
        }
    })
);

results.push(
    await runCase('a conversation start_target the requester cannot open lands on the no-access page', async () => {
        store.clear();
        const launch = captureLaunchState(
            fakeWebApp({
                initData: 'query_id=AA&auth_date=1&hash=deadbeef',
                initDataUnsafe: { start_param: `c${CONVERSATION_CHAT_ID}_${CONVERSATION_ROOT_ID}` },
            })
        );
        expect(NO_ACCESS_PATH === '/no-access', `the no-access path (got ${NO_ACCESS_PATH})`);
        expect(
            launchRouteOf(launch, conversationTarget('none')) === NO_ACCESS_PATH,
            'access none shows the no-permission page instead of opening a page that answers 403'
        );
    })
);

results.push(
    await runCase('a browser tab never applies a conversation target', async () => {
        store.clear();
        store.set('lastRoute', '/c/123/conv');
        const launch = captureLaunchState(fakeWebApp({ initData: '', initDataUnsafe: {} }));
        expect(launch.insideTelegram === false, 'an empty initData means the browser');
        expect(
            launchRouteOf(launch, conversationTarget('member')) === null,
            'without a start_param the browser stays where it was asked to'
        );
    })
);

reportResults(results);
