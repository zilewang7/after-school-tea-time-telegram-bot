export interface VertexFallbackEvent {
    readonly model: string;
    readonly reason: string;
    readonly timestampMs: number;
}

export type VertexFallbackListener = (event: VertexFallbackEvent) => void;

const listeners = new Set<VertexFallbackListener>();

export const onVertexFallback = (listener: VertexFallbackListener): (() => void) => {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
};

export const emitVertexFallback = (event: VertexFallbackEvent): void => {
    for (const listener of listeners) {
        try {
            listener(event);
        } catch (error) {
            console.warn('[gemini-fallback-events] listener failed:', error);
        }
    }
};
