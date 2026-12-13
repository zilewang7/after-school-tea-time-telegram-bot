/**
 * The one log line every Hub fallback writes, with a short error excerpt so a
 * 403 can be told apart (disabled key, WAF page, channel pricing) from the
 * log alone, plus the GCS service agent a large-media permission error names.
 */
import { errorExcerptOf, gcsServiceAgentOf } from './gemini-hub-errors.js';
import { httpStatusOf } from './gemini-tool-request.js';

export interface HubFallbackLogFields {
    readonly model: string;
    readonly route: string;
    readonly reason: string;
    readonly error?: unknown;
    /** Tool rounds whose thought signatures are foreign to the new lane */
    readonly foreignRounds?: number | null;
    /** The failed lane read gs:// media: name the service agent that was refused */
    readonly largeMedia?: boolean;
}

export const logHubFallback = (fields: HubFallbackLogFields): void => {
    const { error } = fields;
    const status = error === undefined ? '-' : (httpStatusOf(error) ?? '-');
    const foreign = fields.foreignRounds === undefined ? '' : ` foreignRounds=${fields.foreignRounds ?? '-'}`;
    const excerpt = error === undefined ? '' : ` msg=${errorExcerptOf(error)}`;
    console.warn(
        `[gemini-fallback] model=${fields.model} route=${fields.route} reason=${fields.reason}${foreign} status=${status}${excerpt}`
    );
    if (fields.largeMedia === true && error !== undefined) {
        const serviceAgent = gcsServiceAgentOf(error);
        if (serviceAgent !== null) {
            // A Hub upstream project whose service agent lacks bucket access (see gcs-share-watch)
            console.warn(`[gemini-gcs-denied] sa=${serviceAgent} status=${status}`);
        }
    }
};
