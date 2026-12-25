/**
 * Lane routing of one Gemini tool loop reply: which client serves each round.
 *
 * A reply starts on the lane prepareRequest picked. On a configured Hub it
 * can move, one way only, to the secondary Hub key (while the reply has had
 * fewer than GEMINI_HUB_SECONDARY_MAX_TOOL_ROUNDS tool rounds), to own Vertex
 * (a Hub or secondary failure, or the round count reaching that limit), or
 * to a bucket-capable lane (gs:// media arriving mid-reply). A round on the
 * secondary always rides its breaker and first-chunk timeout and falls back
 * to Vertex, whichever round it is. Every move after which earlier rounds
 * came from another backend records `switchedAt`: from then on those rounds'
 * thought signatures are rewritten to the sentinel on every request,
 * whatever the target. A resume restores the lane the checkpoint was taken
 * on, so a reply latched to Vertex never sends Vertex signatures back to the
 * Hub.
 */
import type { Content, FunctionDeclaration, GenerateContentConfig, GenerateContentResponse, GoogleGenAI } from '@google/genai';
import type { GeminiCheckpointBackend, GeminiSnapshot } from './gemini-checkpoint.js';
import { emitVertexFallback } from './gemini-fallback-events.js';
import { logHubFallback } from './gemini-fallback-log.js';
import { contentsCarryFileData, withoutFileData } from './gemini-file-data.js';
import { attemptOnHub, hubRetryWaitMs, type HubAttemptOutcome } from './gemini-hub-attempt.js';
import { classifyHubFallback, type HubCircuitBreaker } from './gemini-hub-circuit.js';
import { isEdgeBlock } from './gemini-hub-errors.js';
import { countToolRoundsInContents, rewriteForeignThoughtSignatures } from './gemini-round-contents.js';
import type { OpenedGeminiRound, OpenGeminiRound } from './gemini-round-open.js';
import { injectProxyToolsForSecondary } from './gemini-grounding-proxy.js';
import { adaptToolsForSecondary, liftFunctionResponseImagesForSecondary } from './gemini-secondary-wire.js';
import { toRoundConfig, type GeminiRoundRequest } from './gemini-tool-request.js';

/** maxRetries 1: one transport attempt; the round runner owns recovery */
const SINGLE_ATTEMPT = 1;

type StreamOpener = (transportSignal: AbortSignal) => Promise<AsyncIterable<GenerateContentResponse>>;

export interface GeminiClientSet {
    /** GEMINI_API_URL is set: `primary` is the Hub */
    readonly customEndpoint: boolean;
    readonly primary: GoogleGenAI;
    /** Null whenever `vertexFallback` is: every secondary path ends on own Vertex */
    readonly secondaryHub: GoogleGenAI | null;
    readonly secondaryHubSameHost: boolean;
    readonly vertexFallback: GoogleGenAI | null;
    readonly largeMedia: GoogleGenAI | null;
    readonly largeMediaUsesOwnVertex: boolean;
}

export interface GeminiHubCircuits {
    readonly hub: HubCircuitBreaker;
    readonly hubSecondary: HubCircuitBreaker;
    readonly largeMediaHub: HubCircuitBreaker;
}

export interface GeminiTransport {
    readonly openWithFirstChunkTimeout: (
        open: StreamOpener,
        timeoutMs: number,
        signal: AbortSignal | undefined
    ) => Promise<OpenedGeminiRound>;
    readonly sendWithRetry: (
        open: StreamOpener,
        options: { readonly timeout: number; readonly maxRetries: number; readonly signal?: AbortSignal }
    ) => Promise<AsyncIterable<GenerateContentResponse>>;
    readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
    readonly random: () => number;
}

export interface ToolLoopRoutingSettings {
    readonly hubFirstChunkTimeoutMs: number;
    readonly largeMediaHubTimeoutMs: number;
    /** Per-attempt timeout once a round carries gs:// media */
    readonly largeMediaTimeoutMs: number;
    readonly retryDelayMs: number;
    readonly maxRetries: number;
    readonly secondaryMaxRetries: number;
    readonly secondaryMaxToolRounds: number;
}

export interface ToolLoopRoutingOptions {
    readonly model: string;
    /** The client prepareRequest picked for the reply */
    readonly client: GoogleGenAI;
    /** The lane prepareRequest picked (undefined: the default client) */
    readonly viaLabel: string | undefined;
    readonly baseConfig: GenerateContentConfig;
    /** Per-attempt timeout of non-Hub lanes */
    readonly timeout: number;
    readonly configuredTimeout: number | undefined;
    /** The checkpoint a resume starts from; null for a fresh reply */
    readonly resumeFrom: GeminiSnapshot | null;
    readonly signal: AbortSignal | undefined;
    /** See ThinkingFallback in gemini-platform.ts */
    readonly fallbackThinking: (error: unknown) => boolean;
    readonly clients: GeminiClientSet;
    readonly circuits: GeminiHubCircuits;
    readonly transport: GeminiTransport;
    readonly settings: ToolLoopRoutingSettings;
    /** Optional grounding proxy declarations injected only on hub-secondary */
    readonly secondaryProxyDeclarations?: readonly FunctionDeclaration[];
}

export interface ToolLoopRouting {
    readonly openRound: OpenGeminiRound;
    readonly onStreamBroken: (error: unknown, showedAnswer: boolean) => boolean;
    readonly backendOf: () => GeminiCheckpointBackend;
    readonly switchedAtOf: () => number | null;
    readonly viaLabel: () => string | undefined;
}

/** Where the reply's rounds go now */
interface LaneState {
    readonly backend: GeminiCheckpointBackend;
    /** The client of this lane (the secondary key's on hub-secondary); vertex-fallback sends to own Vertex instead */
    readonly client: GoogleGenAI;
    readonly viaLabel: string | undefined;
    /** The dedicated large-media Hub key (not own Vertex) */
    readonly largeMediaHub: boolean;
    /** The lane's client can read the private gs:// bucket */
    readonly readsBucket: boolean;
    readonly timeout: number;
    /** Tool rounds produced by an earlier backend; null while the reply never switched */
    readonly switchedAt: number | null;
}

const initialBackendOf = (viaLabel: string | undefined): GeminiCheckpointBackend => {
    if (viaLabel === 'hub') return 'hub';
    if (viaLabel === 'large-media' || viaLabel === 'vertex-large-media') return 'large-media';
    return 'direct';
};

const initialLaneOf = (options: ToolLoopRoutingOptions): LaneState => {
    const { viaLabel, clients } = options;
    return {
        backend: initialBackendOf(viaLabel),
        client: options.client,
        viaLabel,
        largeMediaHub: viaLabel === 'large-media' && !clients.largeMediaUsesOwnVertex,
        readsBucket:
            viaLabel === 'large-media' ||
            viaLabel === 'vertex-large-media' ||
            (viaLabel === undefined && !clients.customEndpoint),
        timeout: options.timeout,
        switchedAt: null,
    };
};

const fallbackRouteOf = (lane: LaneState): string =>
    lane.largeMediaHub ? 'vertex-large-media' : 'vertex-fallback';

/** The lane a resumed reply goes on with: the one its checkpoint was taken on */
const resumedLaneOf = (lane: LaneState, snapshot: GeminiSnapshot, clients: GeminiClientSet): LaneState => {
    const resumedBackend = snapshot.backend;
    if (resumedBackend === undefined || resumedBackend === lane.backend) return lane;
    const resumedRounds = snapshot.loop.toolRounds.length;
    if (resumedBackend === 'vertex-fallback' && clients.vertexFallback !== null) {
        return {
            ...lane,
            backend: 'vertex-fallback',
            viaLabel: fallbackRouteOf(lane),
            readsBucket: true,
            switchedAt: snapshot.switchedAtToolRound ?? resumedRounds,
        };
    }
    if (resumedBackend === 'hub-secondary' && lane.backend === 'hub' && clients.secondaryHub !== null) {
        return {
            ...lane,
            backend: 'hub-secondary',
            client: clients.secondaryHub,
            viaLabel: 'hub-secondary',
            switchedAt: snapshot.switchedAtToolRound ?? null,
        };
    }
    // The backend that produced the earlier rounds is not this one: none of
    // their signatures is valid here
    return { ...lane, switchedAt: resumedRounds };
};

export const createToolLoopRouting = (options: ToolLoopRoutingOptions): ToolLoopRouting => {
    const { model, clients, circuits, transport, settings, baseConfig } = options;
    let lane: LaneState = initialLaneOf(options);
    let lastOpenedToolRounds = 0;
    if (options.resumeFrom !== null) {
        lane = resumedLaneOf(lane, options.resumeFrom, clients);
        lastOpenedToolRounds = options.resumeFrom.loop.toolRounds.length;
        if (lane.backend !== initialBackendOf(options.viaLabel)) {
            console.log(
                `[gemini] resume continues on ${lane.viaLabel ?? lane.backend} (foreignRounds=${lane.switchedAt ?? '-'})`
            );
        }
    }

    const hubTimeoutFor = (largeMedia: boolean): number => {
        const laneTimeout = largeMedia ? settings.largeMediaHubTimeoutMs : settings.hubFirstChunkTimeoutMs;
        return options.configuredTimeout === undefined ? laneTimeout : Math.min(options.configuredTimeout, laneTimeout);
    };

    const latchToVertexFallback = (reason: string, roundCount: number, error?: unknown): void => {
        const failedLaneReadBucket = lane.largeMediaHub;
        // Every round before this one came from another backend (the latch is one-way)
        lane = { ...lane, backend: 'vertex-fallback', viaLabel: fallbackRouteOf(lane), readsBucket: true, switchedAt: roundCount };
        logHubFallback({
            model,
            route: fallbackRouteOf(lane),
            reason,
            error,
            foreignRounds: roundCount,
            largeMedia: failedLaneReadBucket,
        });
        emitVertexFallback({ model, reason, timestampMs: Date.now() });
    };

    /** gs:// media arrived on a lane that cannot read the bucket: move to one that can */
    const switchToBucketLane = (roundCount: number): void => {
        const timeout = Math.max(lane.timeout, settings.largeMediaTimeoutMs);
        if (clients.largeMedia !== null) {
            const onHub = !clients.largeMediaUsesOwnVertex;
            lane = {
                backend: 'large-media',
                client: clients.largeMedia,
                viaLabel: onHub ? 'large-media' : 'vertex-large-media',
                largeMediaHub: onHub,
                readsBucket: true,
                timeout,
                switchedAt: roundCount,
            };
        } else if (clients.vertexFallback !== null) {
            lane = {
                ...lane,
                backend: 'vertex-fallback',
                viaLabel: 'vertex-large-media',
                readsBucket: true,
                timeout,
                switchedAt: roundCount,
            };
        } else if (!clients.customEndpoint) {
            lane = {
                ...lane,
                backend: 'direct',
                client: clients.primary,
                viaLabel: undefined,
                readsBucket: true,
                timeout,
                switchedAt: roundCount,
            };
        } else {
            console.warn('[gemini] gs:// media arrived mid-reply but no client can read the bucket; it is left out');
            return;
        }
        console.warn(
            `[gemini] gs:// media arrived mid-reply → ${lane.viaLabel ?? 'default client'} (foreignRounds=${roundCount})`
        );
    };

    /** The round's contents as the current lane must receive them */
    const contentsFor = (roundRequest: GeminiRoundRequest, totalToolRounds: number): Content[] => {
        const signed =
            lane.switchedAt === null
                ? [...roundRequest.contents]
                : rewriteForeignThoughtSignatures(roundRequest.contents, lane.switchedAt, totalToolRounds);
        const bucketFiltered = lane.readsBucket ? signed : withoutFileData(signed);
        return lane.backend === 'hub-secondary'
            ? liftFunctionResponseImagesForSecondary(bucketFiltered)
            : bucketFiltered;
    };

    const secondaryProxyDeclarations = options.secondaryProxyDeclarations ?? [];

    const openerFor =
        (target: GoogleGenAI, roundRequest: GeminiRoundRequest, contents: Content[]): StreamOpener =>
        (transportSignal) => {
            const usesGroundingProxy = lane.backend === 'hub-secondary' || lane.viaLabel === 'opencode-go';
            const withProxy =
                usesGroundingProxy && secondaryProxyDeclarations.length > 0
                    ? injectProxyToolsForSecondary(roundRequest, secondaryProxyDeclarations)
                    : roundRequest;
            const effectiveRequest =
                lane.backend === 'hub-secondary'
                    ? { ...withProxy, tools: adaptToolsForSecondary(withProxy.tools) }
                    : withProxy;
            return target.models.generateContentStream({
                model,
                contents,
                config: toRoundConfig(baseConfig, effectiveRequest, transportSignal),
            });
        };

    const withThinkingFallback = async (open: () => Promise<OpenedGeminiRound>): Promise<OpenedGeminiRound> => {
        try {
            return await open();
        } catch (error) {
            // A rejected thinking level is answered at once and is no failed
            // attempt of the round: the same attempt goes out again with the
            // downgraded level, and so does every later request
            if (!options.fallbackThinking(error)) throw error;
            return await open();
        }
    };

    const openOnClient = (
        target: GoogleGenAI,
        roundRequest: GeminiRoundRequest,
        totalToolRounds: number,
        attemptSignal: AbortSignal
    ): Promise<OpenedGeminiRound> =>
        withThinkingFallback(async () => {
            const requestStartedAt = Date.now();
            const stream = await transport.sendWithRetry(
                openerFor(target, roundRequest, contentsFor(roundRequest, totalToolRounds)),
                { timeout: lane.timeout, maxRetries: SINGLE_ATTEMPT, signal: attemptSignal }
            );
            return { stream, requestStartedAt, streamOpenedAt: Date.now() };
        });

    const openWithFirstChunk = (
        target: GoogleGenAI,
        roundRequest: GeminiRoundRequest,
        totalToolRounds: number,
        attemptSignal: AbortSignal,
        timeoutMs: number
    ): Promise<OpenedGeminiRound> =>
        withThinkingFallback(() =>
            transport.openWithFirstChunkTimeout(
                openerFor(target, roundRequest, contentsFor(roundRequest, totalToolRounds)),
                timeoutMs,
                attemptSignal
            )
        );

    const openSecondaryOrVertex = async (
        roundRequest: GeminiRoundRequest,
        attemptSignal: AbortSignal,
        totalToolRounds: number,
        vertex: GoogleGenAI,
        reason: string,
        hubError?: unknown
    ): Promise<OpenedGeminiRound> => {
        const secondary = clients.secondaryHub;
        // A WAF page on the shared host blocks every key there alike; a JSON
        // API error (a disabled key) is the primary key's own problem
        const sameHostBlocked = clients.secondaryHubSameHost && hubError !== undefined && isEdgeBlock(hubError);
        const secondaryEligible =
            secondary !== null &&
            !lane.largeMediaHub &&
            totalToolRounds < settings.secondaryMaxToolRounds &&
            !sameHostBlocked &&
            !contentsCarryFileData(roundRequest.contents);
        if (secondaryEligible) {
            const ticket = circuits.hubSecondary.acquire();
            if (ticket !== 'bypass') {
                const previousLane = lane;
                // Entering after tool rounds (GEMINI_HUB_SECONDARY_MAX_TOOL_ROUNDS >= 2):
                // every earlier round came from another key, so its signature is foreign here
                lane = {
                    ...lane,
                    backend: 'hub-secondary',
                    client: secondary,
                    viaLabel: 'hub-secondary',
                    switchedAt: totalToolRounds > 0 ? totalToolRounds : lane.switchedAt,
                };
                logHubFallback({ model, route: 'hub-secondary', reason, error: hubError });
                let outcome: HubAttemptOutcome<OpenedGeminiRound>;
                try {
                    outcome = await attemptOnHub({
                        circuit: circuits.hubSecondary,
                        ticket,
                        open: () =>
                            openWithFirstChunk(secondary, roundRequest, totalToolRounds, attemptSignal, hubTimeoutFor(false)),
                        largeMedia: false,
                        maxRetries: settings.secondaryMaxRetries,
                        isStopped: () => attemptSignal.aborted,
                        waitBeforeRetry: (attempt) =>
                            transport.sleep(hubRetryWaitMs(settings.retryDelayMs, attempt, transport.random), attemptSignal),
                    });
                } catch (error) {
                    // The secondary served nothing: the next attempt starts where this one did
                    lane = previousLane;
                    throw error;
                }
                if (outcome.kind === 'opened') return outcome.value;
                latchToVertexFallback('hub-secondary-err', totalToolRounds, outcome.error);
                return openOnClient(vertex, roundRequest, totalToolRounds, attemptSignal);
            }
        }
        latchToVertexFallback(reason, totalToolRounds, hubError);
        return openOnClient(vertex, roundRequest, totalToolRounds, attemptSignal);
    };

    const openOnHubLane = async (
        roundRequest: GeminiRoundRequest,
        attemptSignal: AbortSignal,
        totalToolRounds: number,
        vertex: GoogleGenAI
    ): Promise<OpenedGeminiRound> => {
        const largeMedia = lane.largeMediaHub;
        const circuit = largeMedia ? circuits.largeMediaHub : circuits.hub;
        const ticket = circuit.acquire();
        if (ticket === 'bypass') {
            return openSecondaryOrVertex(roundRequest, attemptSignal, totalToolRounds, vertex, 'cb-open');
        }
        const hubClient = lane.client;
        const outcome = await attemptOnHub({
            circuit,
            ticket,
            open: () => openWithFirstChunk(hubClient, roundRequest, totalToolRounds, attemptSignal, hubTimeoutFor(largeMedia)),
            largeMedia,
            maxRetries: settings.maxRetries,
            isStopped: () => attemptSignal.aborted,
            waitBeforeRetry: (attempt) =>
                transport.sleep(hubRetryWaitMs(settings.retryDelayMs, attempt, transport.random), attemptSignal),
        });
        if (outcome.kind === 'opened') return outcome.value;
        return openSecondaryOrVertex(roundRequest, attemptSignal, totalToolRounds, vertex, 'hub-err', outcome.error);
    };

    /**
     * A later round of a reply already on the secondary key (allowed while
     * GEMINI_HUB_SECONDARY_MAX_TOOL_ROUNDS >= 2): the same breaker, single
     * attempt and first-chunk timeout as Round 1 there, and own Vertex when
     * it fails. A failure that must reach the caller leaves the lane as it is.
     */
    const openOnSecondaryLane = async (
        roundRequest: GeminiRoundRequest,
        attemptSignal: AbortSignal,
        totalToolRounds: number,
        vertex: GoogleGenAI
    ): Promise<OpenedGeminiRound> => {
        const ticket = circuits.hubSecondary.acquire();
        if (ticket === 'bypass') {
            latchToVertexFallback('hub-secondary-cb-open', totalToolRounds);
            return openOnClient(vertex, roundRequest, totalToolRounds, attemptSignal);
        }
        const secondaryClient = lane.client;
        const outcome = await attemptOnHub({
            circuit: circuits.hubSecondary,
            ticket,
            open: () =>
                openWithFirstChunk(secondaryClient, roundRequest, totalToolRounds, attemptSignal, hubTimeoutFor(false)),
            largeMedia: false,
            maxRetries: settings.secondaryMaxRetries,
            isStopped: () => attemptSignal.aborted,
            waitBeforeRetry: (attempt) =>
                transport.sleep(hubRetryWaitMs(settings.retryDelayMs, attempt, transport.random), attemptSignal),
        });
        if (outcome.kind === 'opened') return outcome.value;
        latchToVertexFallback('hub-secondary-err', totalToolRounds, outcome.error);
        return openOnClient(vertex, roundRequest, totalToolRounds, attemptSignal);
    };

    const openRound: OpenGeminiRound = async (roundRequest, attemptSignal) => {
        const totalToolRounds = countToolRoundsInContents(roundRequest.contents);
        lastOpenedToolRounds = totalToolRounds;
        if (!lane.readsBucket && contentsCarryFileData(roundRequest.contents)) {
            switchToBucketLane(totalToolRounds);
        }
        const vertex = clients.vertexFallback;

        // Round 1 ran on the no-cache secondary key and the model went on with
        // tools: the remaining rounds go to own Vertex for its prefix cache
        if (lane.backend === 'hub-secondary' && vertex !== null && totalToolRounds >= settings.secondaryMaxToolRounds) {
            latchToVertexFallback('secondary-multiround', totalToolRounds);
            return openOnClient(vertex, roundRequest, totalToolRounds, attemptSignal);
        }
        if (lane.backend === 'hub-secondary' && vertex !== null) {
            return openOnSecondaryLane(roundRequest, attemptSignal, totalToolRounds, vertex);
        }

        const onHubLane = lane.backend === 'hub' || (lane.backend === 'large-media' && lane.largeMediaHub);
        if (onHubLane && vertex !== null) {
            return openOnHubLane(roundRequest, attemptSignal, totalToolRounds, vertex);
        }

        // lane.client is the lane's own client (the secondary key's included)
        const target = lane.backend === 'vertex-fallback' && vertex !== null ? vertex : lane.client;
        return openOnClient(target, roundRequest, totalToolRounds, attemptSignal);
    };

    const onStreamBroken = (error: unknown, showedAnswer: boolean): boolean => {
        if (showedAnswer || clients.vertexFallback === null) return false;
        const onLargeMediaHub = lane.backend === 'large-media' && lane.largeMediaHub;
        if (lane.backend !== 'hub' && lane.backend !== 'hub-secondary' && !onLargeMediaHub) return false;
        const action = classifyHubFallback(error, options.signal?.aborted === true, { largeMedia: onLargeMediaHub });
        if (action === 'none') return false;
        const onSecondary = lane.backend === 'hub-secondary';
        const circuit = onSecondary ? circuits.hubSecondary : onLargeMediaHub ? circuits.largeMediaHub : circuits.hub;
        // The ticket of this round was settled when the stream opened; the break counts on its own
        if (action !== 'immediate_fallback_no_cb') {
            circuit.recordFailure('hub', { immediateOpen: action === 'immediate_fallback_open_cb' });
        }
        latchToVertexFallback(onSecondary ? 'hub-secondary-stream-err' : 'hub-stream-err', lastOpenedToolRounds, error);
        return true;
    };

    return {
        openRound,
        onStreamBroken,
        backendOf: () => lane.backend,
        switchedAtOf: () => lane.switchedAt,
        viaLabel: () => lane.viaLabel,
    };
};
