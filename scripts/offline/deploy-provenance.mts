/**
 * Offline cases for `scripts/deploy/provenance.mts`: when `deploy:check`
 * accepts an image as traceable to a verified commit. Covers a hand-built
 * image labelled with a real commit (no `k-on-bot:<short>` tag, or a tag on
 * another image), the verified-tree label (missing, unverified, wrong commit)
 * and the leniency for images released before the label existed.
 *
 * Run: pnpm test:offline deploy-provenance
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import { VERIFIED_TREE_LABEL } from '../deploy/image.mts';
import {
    assessImageProvenance,
    decideRollbackTag,
    shortImageId,
    type ImageProvenanceFacts,
    type RollbackFacts,
} from '../deploy/provenance.mts';

const BUILT_ID = `sha256:${'a1'.repeat(32)}`;
const HAND_BUILT_ID = `sha256:7b93b79f24d8${'0'.repeat(52)}`;
const TREE = 'a530ef21d0aa59da7e6fd873936b24c93c32f990';
const OTHER_TREE = '11e8c302c34cbc9de6b63022e41707852ed5b0a4';

/** An image deploy:build made for e5703e3 from its verified tree */
const traceable: ImageProvenanceFacts = {
    subject: 'local image `k-on-bot:latest`',
    commitShort: 'e5703e3',
    imageId: BUILT_ID,
    versionTagImageId: BUILT_ID,
    verifiedTree: TREE,
    expectedTree: TREE,
    verifiedTrees: new Set([TREE, OTHER_TREE]),
    missingLabel: 'problem',
};

const results: CaseResult[] = [];

results.push(
    await runCase('the image deploy:build tagged for a verified commit passes', () => {
        const verdict = assessImageProvenance(traceable);
        expect(verdict.problems.length === 0, `no problems, got: ${verdict.problems.join(' | ')}`);
        expect(verdict.warnings.length === 0, `no warnings, got: ${verdict.warnings.join(' | ')}`);
    })
);

results.push(
    await runCase('a hand build labelled with the commit but without k-on-bot:<short> is a problem', () => {
        const verdict = assessImageProvenance({
            ...traceable,
            imageId: HAND_BUILT_ID,
            versionTagImageId: null,
            verifiedTree: null,
            missingLabel: 'warning',
        });
        expect(verdict.problems.length === 1, `one problem, got ${verdict.problems.length}`);
        const problem = verdict.problems[0] ?? '';
        expect(problem.includes('no `k-on-bot:e5703e3` tag'), `names the missing tag: ${problem}`);
        expect(problem.includes('7b93b79f24d8'), `names the image: ${problem}`);
        expect(verdict.warnings.length === 1, 'the missing label alone is only a warning here');
    })
);

results.push(
    await runCase('k-on-bot:<short> on another image is a problem even when every label is right', () => {
        const verdict = assessImageProvenance({ ...traceable, imageId: HAND_BUILT_ID });
        expect(verdict.problems.length === 1, `one problem, got ${verdict.problems.length}`);
        const problem = verdict.problems[0] ?? '';
        expect(
            problem.includes('7b93b79f24d8') && problem.includes(shortImageId(BUILT_ID)),
            `names both images: ${problem}`
        );
    })
);

results.push(
    await runCase('a missing verified-tree label fails what ships and only warns for what runs', () => {
        const shipping = assessImageProvenance({ ...traceable, verifiedTree: null, missingLabel: 'problem' });
        expect(shipping.problems.length === 1, 'missing label on the image to ship is a problem');
        expect(shipping.problems[0]?.includes(VERIFIED_TREE_LABEL) === true, 'the problem names the label');
        expect(shipping.problems[0]?.includes('pnpm deploy:build') === true, 'the problem says how to fix it');

        const running = assessImageProvenance({ ...traceable, verifiedTree: null, missingLabel: 'warning' });
        expect(running.problems.length === 0, 'missing label on a pre-label running image is not a problem');
        expect(running.warnings.length === 1, 'but it is a warning');
    })
);

results.push(
    await runCase('a verified-tree label without a passing verify record is a problem', () => {
        const unverifiedTree = 'ffffffffffffffffffffffffffffffffffffffff';
        const verdict = assessImageProvenance({ ...traceable, verifiedTree: unverifiedTree, expectedTree: unverifiedTree });
        expect(verdict.problems.length === 1, `one problem, got ${verdict.problems.length}`);
        expect(verdict.problems[0]?.includes('no passing `pnpm verify` record') === true, verdict.problems[0] ?? '');
    })
);

results.push(
    await runCase("a verified tree that is not the claimed commit's tree is a problem", () => {
        const verdict = assessImageProvenance({ ...traceable, verifiedTree: OTHER_TREE });
        expect(verdict.problems.length === 1, `one problem, got ${verdict.problems.length}`);
        const problem = verdict.problems[0] ?? '';
        expect(problem.includes(OTHER_TREE.slice(0, 12)) && problem.includes(TREE.slice(0, 12)), problem);
    })
);

results.push(
    await runCase('a claimed commit unknown to this checkout only warns about the tree match', () => {
        const verdict = assessImageProvenance({ ...traceable, expectedTree: null });
        expect(verdict.problems.length === 0, `no problems, got: ${verdict.problems.join(' | ')}`);
        expect(verdict.warnings.length === 1 && verdict.warnings[0]?.includes('e5703e3') === true, 'warns about the commit');
    })
);

results.push(
    await runCase('shortImageId drops the digest prefix', () => {
        expect(shortImageId(HAND_BUILT_ID) === '7b93b79f24d8', shortImageId(HAND_BUILT_ID));
        expect(shortImageId('7b93b79f24d8c975') === '7b93b79f24d8', 'works without the prefix');
    })
);

results.push(
    await runCase('rollback moves only to a running image deploy:build tagged for its commit', () => {
        const releasedId = `sha256:${'c9'.repeat(32)}`;
        const released: RollbackFacts = {
            runningImageId: releasedId,
            runningRevision: 'd6627dc',
            runningVersionTagImageId: releasedId,
            builtImageId: BUILT_ID,
        };
        const moved = decideRollbackTag(released);
        expect(moved.kind === 'tag' && moved.imageId === releasedId, 'a traceable running image becomes the rollback');

        const handBuilt = decideRollbackTag({ ...released, runningImageId: HAND_BUILT_ID, runningRevision: 'e5703e3', runningVersionTagImageId: null });
        expect(
            handBuilt.kind === 'keep' && handBuilt.reason.includes('7b93b79f24d8') && handBuilt.reason.includes('e5703e3'),
            `a hand build without its version tag keeps the old rollback (${JSON.stringify(handBuilt)})`
        );
        const retagged = decideRollbackTag({ ...released, runningImageId: HAND_BUILT_ID });
        expect(retagged.kind === 'keep', 'a version tag on another image does not vouch for the running one');
        const unnamed = decideRollbackTag({ ...released, runningRevision: null });
        expect(unnamed.kind === 'keep' && unnamed.reason.includes('names no commit'), 'an image naming no commit keeps it');
        const same = decideRollbackTag({ ...released, builtImageId: releasedId });
        expect(same.kind === 'keep', 'rebuilding what runs leaves the rollback alone');
        const stopped = decideRollbackTag({ ...released, runningImageId: null });
        expect(stopped.kind === 'keep', 'nothing running leaves the rollback alone');
    })
);

reportResults(results);
