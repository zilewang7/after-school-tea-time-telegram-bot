// Thin re-export of the single-source panel HTTP API DTOs in `src/shared/contracts/`.
// Keeps all webapp & offline test imports stable without duplicating a single interface.

export type * from '../../../src/shared/contracts/addendum.js';
export type * from '../../../src/shared/contracts/chat-settings.js';
export type * from '../../../src/shared/contracts/common.js';
export type * from '../../../src/shared/contracts/conversations.js';
export type * from '../../../src/shared/contracts/errors.js';
export type * from '../../../src/shared/contracts/issues.js';
export type * from '../../../src/shared/contracts/model-catalog.js';
export type * from '../../../src/shared/contracts/notepad.js';
export type * from '../../../src/shared/contracts/prompt-templates.js';
export type * from '../../../src/shared/contracts/replies.js';
export type * from '../../../src/shared/contracts/scheduled-tasks.js';
export type * from '../../../src/shared/contracts/shares.js';
export type * from '../../../src/shared/contracts/stats.js';
export type * from '../../../src/shared/contracts/status.js';
export type * from '../../../src/shared/contracts/thinking-effort.js';
export type * from '../../../src/shared/contracts/tool-groups.js';

import type { VisibleChatAccess } from '../../../src/shared/contracts/common.js';
import type { PanelErrorBody, PanelErrorCode } from '../../../src/shared/contracts/errors.js';

/** Webapp compatibility aliases for wire contract names */
export type ApiErrorCode = PanelErrorCode;
export type ApiErrorBody = PanelErrorBody;
export type ChatAccess = VisibleChatAccess;
