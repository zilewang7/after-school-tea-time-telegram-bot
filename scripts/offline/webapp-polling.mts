/**
 * Offline unit tests for visibility-aware polling and interval schedulers.
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import {
    MIN_RESUME_GAP_MS,
    startVisibilityInterval,
    startVisibilityPolling,
} from '../../webapp/src/hooks/visibility-polling.ts';
import type { VisibilitySchedulerEnv } from '../../webapp/src/hooks/visibility-polling.ts';

interface FakeClock {
    env: VisibilitySchedulerEnv;
    advance(ms: number): Promise<void>;
    setVisible(visible: boolean): void;
    pendingTimers(): number;
}

const createFakeClock = (initiallyVisible = true): FakeClock => {
    let nowMs = 10_000;
    let visible = initiallyVisible;
    let nextId = 1;
    const listeners = new Set<() => void>();
    const timers = new Map<number, { fireAt: number; callback: () => void }>();

    const flushMicrotasks = async (): Promise<void> => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
    };

    const env: VisibilitySchedulerEnv = {
        now: () => nowMs,
        isVisible: () => visible,
        subscribeVisibility: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        scheduleTimeout: (callback, delayMs) => {
            const id = nextId++;
            timers.set(id, { fireAt: nowMs + delayMs, callback });
            return () => {
                timers.delete(id);
            };
        },
    };

    return {
        env,
        pendingTimers: () => timers.size,
        setVisible: (nextVisible: boolean) => {
            visible = nextVisible;
            for (const listener of listeners) listener();
        },
        advance: async (ms: number) => {
            const target = nowMs + ms;
            while (true) {
                let earliestId: number | null = null;
                let earliestAt = Infinity;
                for (const [id, entry] of timers) {
                    if (entry.fireAt <= target && entry.fireAt < earliestAt) {
                        earliestAt = entry.fireAt;
                        earliestId = id;
                    }
                }
                if (earliestId === null) break;
                const entry = timers.get(earliestId)!;
                timers.delete(earliestId);
                nowMs = entry.fireAt;
                entry.callback();
                await flushMicrotasks();
            }
            nowMs = target;
            await flushMicrotasks();
        },
    };
};

const results: CaseResult[] = [];

results.push(await runCase('polling pauses while hidden and immediately refreshes when visible after >= MIN_RESUME_GAP_MS', async () => {
    const clock = createFakeClock(true);
    let runs = 0;
    const stop = startVisibilityPolling({
        intervalMs: 5000,
        immediate: true,
        env: clock.env,
        run: () => {
            runs += 1;
        },
    });
    await clock.advance(0);
    expect(runs === 1 && clock.pendingTimers() === 1, 'initial immediate run scheduled next poll');

    // Background tab: cancels scheduled poll, 0 runs over 30s
    clock.setVisible(false);
    expect(clock.pendingTimers() === 0, 'timer cleared on hidden');
    await clock.advance(30_000);
    expect(runs === 1, 'zero background requests while hidden');

    // Return to foreground after 30s (>= 1500ms): immediate refresh
    clock.setVisible(true);
    await clock.advance(0);
    expect(runs === 2 && clock.pendingTimers() === 1, 'immediate refresh on return after long hide');

    stop();
    expect(clock.pendingTimers() === 0, 'stop clears timer');
}));

results.push(await runCase('rapid background/foreground toggle debounces resume by remaining MIN_RESUME_GAP_MS', async () => {
    const clock = createFakeClock(true);
    let runs = 0;
    const stop = startVisibilityPolling({
        intervalMs: 5000,
        immediate: true,
        env: clock.env,
        run: () => {
            runs += 1;
        },
    });
    await clock.advance(0);
    expect(runs === 1, 'initial run');

    // Hide after 500ms, show again at 700ms (< 1500ms since last run)
    await clock.advance(500);
    clock.setVisible(false);
    await clock.advance(200);
    clock.setVisible(true);
    await clock.advance(0);
    expect(runs === 1, 'no immediate burst when elapsed < MIN_RESUME_GAP_MS');

    // Remaining gap is 1500 - 700 = 800ms
    await clock.advance(799);
    expect(runs === 1, 'still waiting 1ms before gap');
    await clock.advance(1);
    expect(runs === 2, 'debounced resume fires right at MIN_RESUME_GAP_MS');

    // Next poll resumes normal 5000ms cadence
    await clock.advance(5000);
    expect(runs === 3 && MIN_RESUME_GAP_MS === 1500, 'normal cadence restored');

    stop();
}));

results.push(await runCase('startVisibilityInterval pauses in background and ticks immediately on becoming visible', async () => {
    const clock = createFakeClock(true);
    let ticks = 0;
    const stop = startVisibilityInterval({
        intervalMs: 1000,
        env: clock.env,
        tick: () => {
            ticks += 1;
        },
    });

    await clock.advance(2500);
    expect(ticks === 2, 'two 1s ticks while visible');

    clock.setVisible(false);
    await clock.advance(10_000);
    expect(ticks === 2, 'zero ticks while hidden');

    clock.setVisible(true);
    expect(ticks === 3, 'immediate catch-up tick when returning to foreground');
    await clock.advance(1000);
    expect(ticks === 4, 'interval resumed');

    stop();
}));

reportResults(results);
