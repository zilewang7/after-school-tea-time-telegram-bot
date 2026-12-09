/**
 * Offline cases for the panel's prompt template form validation (`webapp/src/features/templates/template-rules.ts`) backed by
 * `src/shared/contracts/prompt-templates.ts`.
 *
 * Run: npx tsx scripts/offline/webapp-prompt-templates.mts
 */
import { expect, reportResults, runCase, type CaseResult } from './harness.mts';
import { MODEL_PATTERN_MAX_LENGTH } from '../../src/shared/contracts/prompt-templates.js';
import { validatePromptTemplateDraft } from '../../webapp/src/features/templates/template-rules.ts';

const results: CaseResult[] = [];

results.push(
    await runCase('template name rejects newlines and control characters just like the backend', () => {
        const withNewline = validatePromptTemplateDraft({
            name: '行一\n行二',
            content: '正文',
            patternsText: '',
            visibility: 'global',
            enabled: true,
            sortOrderText: '0',
        });
        expect(!withNewline.valid && withNewline.nameError !== null, 'newline rejected');

        const withControl = validatePromptTemplateDraft({
            name: '控制\u0007字符',
            content: '正文',
            patternsText: '',
            visibility: 'global',
            enabled: true,
            sortOrderText: '0',
        });
        expect(!withControl.valid && withControl.nameError !== null, 'C0 control rejected');
    })
);

results.push(
    await runCase('model patterns count Unicode code points rather than UTF-16 units', () => {
        const emoji64 = '😀'.repeat(MODEL_PATTERN_MAX_LENGTH);
        const emoji65 = '😀'.repeat(MODEL_PATTERN_MAX_LENGTH + 1);

        const accepted = validatePromptTemplateDraft({
            name: '表情规则',
            content: '正文',
            patternsText: emoji64,
            visibility: 'global',
            enabled: true,
            sortOrderText: '0',
        });
        expect(accepted.valid && accepted.patternsError === null, '64 astral emoji code points accepted');

        const rejected = validatePromptTemplateDraft({
            name: '表情规则',
            content: '正文',
            patternsText: emoji65,
            visibility: 'global',
            enabled: true,
            sortOrderText: '0',
        });
        expect(!rejected.valid && rejected.patternsError !== null, '65 astral emoji code points rejected');
    })
);

reportResults(results);
