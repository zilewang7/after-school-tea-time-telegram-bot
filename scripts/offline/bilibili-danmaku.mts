/**
 * Offline case for Bilibili danmaku extraction, XML/ASS parsing, rendering,
 * and archive snapshot persistence.
 *
 * Run: pnpm test:offline bilibili-danmaku
 */
import { expect, reportResults, runCase, setupOfflineDb, type CaseResult } from './harness.mts';

await setupOfflineDb();

const cases: Array<{ name: string; body: () => Promise<void> }> = [
    {
        name: 'bilifeed video messages get their danmaku extracted and rendered',
        body: async () => {
            const {
                isBilifeedVideoMessage,
                extractBilibiliVideoRef,
                parseDanmakuXml,
                selectDanmaku,
                renderDanmakuBlock,
                saveDanmakuSnapshot,
                loadArchivedDanmakuBlock,
            } = await import('../../src/services/bilibili-danmaku-service.js');

            // --- trigger condition ---
            const inlinePost = {
                text: '[标题](https://www.bilibili.com/video/av117189625585269?p=1)',
                viaBot: '@bilifeedbot',
                forwardOrigin: null,
                mediaHint: 'a video',
            };
            const forwardedPost = {
                ...inlinePost,
                viaBot: null,
                forwardOrigin: 'user Bilibili Feed Bot',
            };
            expect(
                isBilifeedVideoMessage(inlinePost) && isBilifeedVideoMessage(forwardedPost),
                'inline via @bilifeedbot and forwards of it both trigger'
            );
            expect(
                !isBilifeedVideoMessage({ ...inlinePost, mediaHint: 'a picture' }),
                'a bilifeed post without a video does not trigger'
            );
            expect(
                !isBilifeedVideoMessage({ ...inlinePost, viaBot: '@gif' }),
                'a video via some other inline bot does not trigger'
            );

            // --- video reference extraction ---
            const avRef = extractBilibiliVideoRef(inlinePost.text);
            expect(
                avRef?.aid === '117189625585269' && avRef.bvid === null && avRef.page === 1,
                'the avid and page are read out of the markdown link'
            );
            const bvRef = extractBilibiliVideoRef(
                'look https://www.bilibili.com/video/BV1uht86rEDA?p=3&t=10 nice'
            );
            expect(
                bvRef?.bvid === 'BV1uht86rEDA' && bvRef.page === 3,
                'BV ids and a mid-query p= parameter are extracted'
            );
            expect(
                extractBilibiliVideoRef('no video here') === null,
                'a text without a video link yields no reference'
            );

            // --- XML parsing (entities decoded, empty lines dropped) ---
            const xml =
                '<?xml version="1.0"?><i><maxlimit>1000</maxlimit>' +
                '<d p="126.248,5,25,16777215,1788202194,0,a1,90001,10">是不是太正常了</d>' +
                '<d p="3.5,1,25,16777215,1788202194,0,a2,90002,4">A &amp;&lt;B&gt; &#33; ok</d>' +
                '<d p="60,1,25,16777215,1788202194,0,a3,90003,7">   </d>' +
                '</i>';
            const entries = parseDanmakuXml(xml);
            expect(
                entries.length === 2 && entries[1]?.text === 'A &<B> ! ok',
                'danmaku lines are parsed and XML entities are decoded'
            );
            expect(
                entries[0]?.timeSec === 126.248 && entries[0].weight === 10,
                'appearance time and weight come from the p attribute'
            );

            // --- over-cap selection keeps the heavy ones, in timeline order ---
            const many = Array.from({ length: 10 }, (_, i) => ({
                timeSec: 10 - i,
                weight: i,
                text: `w${i}`,
            }));
            const picked = selectDanmaku(many, 3);
            expect(
                picked.map((entry) => entry.text).join(',') === 'w9,w8,w7' &&
                    // NaN when an entry is missing, so the comparison fails
                    (picked[0]?.timeSec ?? Number.NaN) < (picked[2]?.timeSec ?? Number.NaN),
                'selection keeps the highest-weight danmaku and restores timeline order'
            );

            // --- rendered block ---
            const block = renderDanmakuBlock(
                { aid: null, bvid: 'BV1uht86rEDA', page: 2 },
                entries
            );
            expect(
                Boolean(
                    block?.startsWith('[system]') &&
                        block.includes('BV1uht86rEDA P2') &&
                        block.includes('[02:06] 是不是太正常了') &&
                        block.includes('[00:03] A &<B> ! ok')
                ),
                'the block carries the video label and mm:ss-stamped lines'
            );
            expect(
                renderDanmakuBlock({ aid: '1', bvid: null, page: 1 }, []) === null,
                'no danmaku means no block at all'
            );

            // --- archive snapshot roundtrip (deletion fallback) ---
            const snapshotRef = { aid: '999000111', bvid: null, page: 1 };
            await saveDanmakuSnapshot(snapshotRef, entries);
            const archived = await loadArchivedDanmakuBlock(snapshotRef);
            expect(
                Boolean(
                    archived?.includes('弹幕存档快照') &&
                        archived.includes('av999000111') &&
                        archived.includes('[02:06] 是不是太正常了')
                ),
                'a persisted snapshot renders back as a marked archive block'
            );
            await saveDanmakuSnapshot(snapshotRef, []);
            expect(
                (await loadArchivedDanmakuBlock(snapshotRef)) === archived,
                'an empty fetch result never overwrites an existing snapshot'
            );
            expect(
                (await loadArchivedDanmakuBlock({ aid: '404404', bvid: null, page: 1 })) ===
                    null,
                'a video never snapshotted has no archive to fall back to'
            );

            // --- Internet Archive fallback helpers ---
            const { avToBv, parseAssDanmaku } = await import(
                '../../src/services/bilibili-danmaku-archive.js'
            );
            expect(
                // Both pairs verified against bilibili's own API
                avToBv('117189961058874') === 'BV1uht86rEDA' &&
                    avToBv('170001') === 'BV17x411w7KC',
                'the offline av→BV conversion matches known pairs'
            );
            expect(avToBv('not a number') === null, 'a malformed avid converts to null');

            const ass = [
                '[Events]',
                'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
                'Dialogue: 0,0:02:06.24,0:02:16.24,R2L,,0,0,0,,{\\move(1920,50,-200,50)}是不是太正常了',
                'Dialogue: 0,0:00:03.50,0:00:13.50,R2L,,0,0,0,,带逗号,的弹幕',
                'Dialogue: 0,0:00:09.00,0:00:19.00,R2L,,0,0,0,,{\\pos(960,50)}',
            ].join('\n');
            const assEntries = parseAssDanmaku(ass);
            expect(
                assEntries.length === 2 &&
                    assEntries[0]?.text === '是不是太正常了' &&
                    Math.abs(assEntries[0].timeSec - 126.24) < 0.001 &&
                    assEntries[1]?.text === '带逗号,的弹幕',
                'ASS dialogues parse into timed danmaku with override tags stripped'
            );
        },
    },
];

const results: CaseResult[] = [];
for (const testCase of cases) {
    results.push(await runCase(testCase.name, testCase.body));
}
reportResults(results);
