import type { PanelErrorCode } from '../contracts';

export interface ApiErrorEnvelope {
    status: number;
    code: PanelErrorCode;
    message: string;
}
