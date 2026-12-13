/**
 * Decides whether an image can be traced back to a verified commit. Pure: the
 * docker and git facts are read by the caller (`check.mts`), so the rules can
 * be tested offline.
 *
 * An image is traceable when it is the very image `deploy:build` tagged
 * `k-on-bot:<short>` for the commit it claims, and its verified-tree label
 * names a tree that passed `pnpm verify` and belongs to that commit. A
 * revision label alone proves nothing: a hand build can set it to any commit.
 */
import { VERIFIED_TREE_LABEL, versionImageTag } from './image.mts';

export interface ImageProvenanceFacts {
    /** How messages name the image, e.g. "local image `k-on-bot:latest`" */
    readonly subject: string;
    /** Short commit the image claims to carry */
    readonly commitShort: string;
    readonly imageId: string;
    /** Image ID behind `k-on-bot:<commitShort>`; null when that tag does not exist */
    readonly versionTagImageId: string | null;
    /** Value of the verified-tree label on the image; null when absent */
    readonly verifiedTree: string | null;
    /** Tree of the claimed commit; null when this checkout does not know the commit */
    readonly expectedTree: string | null;
    readonly verifiedTrees: ReadonlySet<string>;
    /** Images built before `deploy:build` set the label lack it: a problem or only a warning */
    readonly missingLabel: 'problem' | 'warning';
}

export interface ProvenanceVerdict {
    readonly problems: readonly string[];
    readonly warnings: readonly string[];
}

/** `sha256:7b93b79f24d8…` -> `7b93b79f24d8` */
export const shortImageId = (imageId: string): string => imageId.replace(/^sha256:/, '').slice(0, 12);

const shortTree = (tree: string): string => tree.slice(0, 12);

const tagProblem = (facts: ImageProvenanceFacts): string | null => {
    const tag = versionImageTag(facts.commitShort);
    if (facts.versionTagImageId === null) {
        return (
            `${facts.subject} (${shortImageId(facts.imageId)}) claims ${facts.commitShort}, but there is no \`${tag}\` tag; ` +
            '`pnpm deploy:build` tags every image it builds, so this one was built another way (e.g. by hand from a working tree) and may not match git'
        );
    }
    if (facts.versionTagImageId !== facts.imageId) {
        return (
            `${facts.subject} (${shortImageId(facts.imageId)}) claims ${facts.commitShort}, but \`${tag}\` that \`pnpm deploy:build\` made is ` +
            `${shortImageId(facts.versionTagImageId)}; this image was built or tagged another way and may not match git`
        );
    }
    return null;
};

export const assessImageProvenance = (facts: ImageProvenanceFacts): ProvenanceVerdict => {
    const problems: string[] = [];
    const warnings: string[] = [];

    const mismatch = tagProblem(facts);
    if (mismatch !== null) problems.push(mismatch);

    if (facts.verifiedTree === null) {
        const missing = `${facts.subject} has no \`${VERIFIED_TREE_LABEL}\` label (images built by hand or before \`pnpm deploy:build\` set it lack it)`;
        if (facts.missingLabel === 'problem') problems.push(`${missing}; run \`pnpm deploy:build\` again`);
        else warnings.push(missing);
        return { problems, warnings };
    }

    if (!facts.verifiedTrees.has(facts.verifiedTree)) {
        problems.push(
            `${facts.subject} carries verified tree ${shortTree(facts.verifiedTree)}, which has no passing \`pnpm verify\` record`
        );
    }
    if (facts.expectedTree === null) {
        warnings.push(`${facts.commitShort} is not in this checkout, so the tree of ${facts.subject} cannot be matched to it`);
    } else if (facts.expectedTree !== facts.verifiedTree) {
        problems.push(
            `${facts.subject} carries verified tree ${shortTree(facts.verifiedTree)}, but ${facts.commitShort} has tree ${shortTree(facts.expectedTree)}`
        );
    }
    return { problems, warnings };
};

export interface RollbackFacts {
    /** Image the production container runs; null when it is not running */
    readonly runningImageId: string | null;
    /** Commit the running image's revision label claims */
    readonly runningRevision: string | null;
    /** Image ID behind `k-on-bot:<runningRevision>`; null when that tag does not exist */
    readonly runningVersionTagImageId: string | null;
    /** Image deploy:build just made */
    readonly builtImageId: string | null;
}

export type RollbackDecision =
    | { readonly kind: 'tag'; readonly imageId: string }
    | { readonly kind: 'keep'; readonly reason: string };

/**
 * Whether `k-on-bot:rollback` moves to the image production runs. Only an
 * image deploy:build tagged for the commit it claims may become the rollback
 * target: a hand build would make the 5-second rollback restore code nobody
 * can trace, so the previous target stays.
 */
export const decideRollbackTag = (facts: RollbackFacts): RollbackDecision => {
    const { runningImageId, builtImageId } = facts;
    if (runningImageId === null) return { kind: 'keep', reason: 'production is not running' };
    if (builtImageId === null || runningImageId === builtImageId) {
        return { kind: 'keep', reason: 'production already runs the built image' };
    }
    if (facts.runningRevision === null) {
        return { kind: 'keep', reason: `the running image ${shortImageId(runningImageId)} names no commit` };
    }
    if (facts.runningVersionTagImageId !== runningImageId) {
        return {
            kind: 'keep',
            reason:
                `the running image ${shortImageId(runningImageId)} claims ${facts.runningRevision}, ` +
                `but it is not \`${versionImageTag(facts.runningRevision)}\` (built another way)`,
        };
    }
    return { kind: 'tag', imageId: runningImageId };
};
