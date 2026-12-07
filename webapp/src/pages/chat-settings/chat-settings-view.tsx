import { useCallback, useMemo } from 'react';
import type { ChatDetailResponse, ChatSettings } from '../../api';
import { NavListItem } from '../../components/nav-list-item';
import type { ChatGeminiPriorityState } from '../../gemini-priority';
import { chatSettingsAuditPath } from '../../routing/paths';
import { ChatSettingsForm } from './chat-settings-form';
import { NotepadSummaryRow } from './notepad-summary-row';
import { RecentAudit } from './recent-audit';
import { TasksSummaryRow } from './tasks-summary-row';
import { ToolSummaryRow } from './tool-summary-row';
import { useChatPromptTemplates } from './use-chat-prompt-templates';

interface ChatSettingsViewProps {
    detail: ChatDetailResponse;
    // The viewer's Telegram user id, to name the creator of someone else's template
    viewerId: number;
    isOwner: boolean;
    models: readonly string[];
    justSaved: boolean;
    onSaved: (settings: ChatSettings) => void;
    onReload: () => void;
}

export const ChatSettingsView = ({
    detail,
    viewerId,
    isOwner,
    models,
    justSaved,
    onSaved,
    onReload,
}: ChatSettingsViewProps) => {
    const { chat, settings, effectiveGeminiPriority, globalGeminiPriority, geminiPriorityCanEnable } = detail;
    // Locking only binds non-owners
    const writable = !settings.settingsLocked || isOwner;
    const geminiPriority = useMemo<ChatGeminiPriorityState>(
        () => ({
            effective: effectiveGeminiPriority,
            globalOn: globalGeminiPriority,
            canEnable: geminiPriorityCanEnable,
        }),
        [effectiveGeminiPriority, globalGeminiPriority, geminiPriorityCanEnable]
    );
    const chatTemplates = useChatPromptTemplates(chat.chatId);
    const { refresh: refreshChatTemplates } = chatTemplates;
    const handleSaved = useCallback(
        (savedSettings: ChatSettings) => {
            onSaved(savedSettings);
            // The rows' enabledInChat state follows the selection that was just saved
            refreshChatTemplates();
        },
        [onSaved, refreshChatTemplates]
    );

    return (
        <>
            <ChatSettingsForm
                // Re-created from server state after every save or refresh, so the draft never drifts from it
                key={settings.updatedAt}
                chatId={chat.chatId}
                settings={settings}
                effectiveModel={detail.effectiveModel}
                globalDefaultModel={detail.globalDefaultModel}
                geminiPriority={geminiPriority}
                thinkingEffortView={detail.thinkingEffortView}
                models={models}
                chatTemplates={chatTemplates}
                viewerId={viewerId}
                isOwner={isOwner}
                writable={writable}
                justSaved={justSaved}
                onSaved={handleSaved}
                onReload={onReload}
            />
            {/* The 7-day summary lives in the 统计 tab, not here */}
            <ToolSummaryRow chatId={chat.chatId} tools={detail.tools} />
            <NotepadSummaryRow chatId={chat.chatId} summary={detail.notepadSummary} />
            <TasksSummaryRow chatId={chat.chatId} />
            {isOwner ? (
                <RecentAudit chatId={chat.chatId} entries={detail.recentAudit} />
            ) : (
                <section className="section">
                    <ul className="list">
                        <NavListItem to={chatSettingsAuditPath(chat.chatId)} label="设置改动记录" />
                    </ul>
                </section>
            )}
        </>
    );
};
