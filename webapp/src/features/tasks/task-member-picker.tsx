import { useCallback, useMemo, useState, type ChangeEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
    SCHEDULE_MAX_MENTION_USERS,
    type ChatMemberOption,
    type ScheduledTaskTargetUserView,
} from '../../contracts';
import { panelQueryKeys, usePanelApi } from '../../query';
import { joinClassNames } from '../../shared';
import { Badge, Spinner } from '../../ui';
import {
    chip,
    chipActive,
    chipGroup,
    fieldGroup,
    fieldLabel,
    fieldLabelRow,
    hint,
    input,
    memberPickerBox,
    memberSearchRow,
    selectedTag,
    selectedTagsRow,
    tagRemoveButton,
} from './tasks.module.css';

export interface TaskMemberPickerProps {
    readonly chatId: number;
    readonly selectedIds: readonly number[];
    readonly initialKnownUsers?: readonly ScheduledTaskTargetUserView[];
    readonly disabled?: boolean;
    readonly onChange: (nextIds: readonly number[]) => void;
}

/**
 * `@` member multi-select backed by `GET /api/chats/:chatId/members` (`chat_members_seen`).
 * Enforces the shared `SCHEDULE_MAX_MENTION_USERS` limit (10).
 */
export const TaskMemberPicker = ({
    chatId,
    selectedIds,
    initialKnownUsers = [],
    disabled = false,
    onChange,
}: TaskMemberPickerProps) => {
    const api = usePanelApi();
    const [searchText, setSearchText] = useState('');

    const membersQuery = useQuery({
        queryKey: panelQueryKeys.chatMembers(chatId, ''),
        queryFn: ({ signal }) => api.getChatMembers(chatId, { limit: 100 }, signal),
        staleTime: 60_000,
    });

    const handleSearchChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setSearchText(event.target.value);
    }, []);

    const members = useMemo<readonly ChatMemberOption[]>(
        () => membersQuery.data?.members ?? [],
        [membersQuery.data]
    );

    const labelByUserId = useMemo(() => {
        const map = new Map<number, string>();
        for (const user of initialKnownUsers) {
            const label =
                user.username !== null && user.username !== ''
                    ? `${user.displayName} (@${user.username})`
                    : user.displayName;
            map.set(user.userId, label);
        }
        for (const member of members) {
            const label =
                member.username !== null && member.username !== ''
                    ? `${member.displayName} (@${member.username})`
                    : member.displayName;
            map.set(member.userId, label);
        }
        return map;
    }, [initialKnownUsers, members]);

    const filteredMembers = useMemo(() => {
        const query = searchText.trim().toLowerCase();
        if (query === '') return members.slice(0, 24);
        return members
            .filter((member) => {
                const haystack = `${member.displayName} ${member.username ?? ''} ${member.userId}`.toLowerCase();
                return haystack.includes(query);
            })
            .slice(0, 24);
    }, [members, searchText]);

    const handleToggleUser = useCallback(
        (userId: number) => {
            if (disabled) return;
            if (selectedIds.includes(userId)) {
                onChange(selectedIds.filter((id) => id !== userId));
                return;
            }
            if (selectedIds.length >= SCHEDULE_MAX_MENTION_USERS) return;
            onChange([...selectedIds, userId]);
        },
        [disabled, onChange, selectedIds]
    );

    const atLimit = selectedIds.length >= SCHEDULE_MAX_MENTION_USERS;

    return (
        <div className={fieldGroup}>
            <div className={fieldLabelRow}>
                <label htmlFor="kob-task-member-search" className={fieldLabel}>
                    @ 提及成员（可选）
                </label>
                <Badge tone={atLimit ? 'warning' : 'neutral'}>
                    {selectedIds.length} / {SCHEDULE_MAX_MENTION_USERS}
                </Badge>
            </div>

            {selectedIds.length > 0 ? (
                <div className={selectedTagsRow} aria-label="已选提及成员">
                    {selectedIds.map((userId) => (
                        <span key={userId} className={selectedTag}>
                            @{labelByUserId.get(userId) ?? `用户 #${userId}`}
                            <button
                                type="button"
                                className={tagRemoveButton}
                                disabled={disabled}
                                aria-label={`移除提及 ${labelByUserId.get(userId) ?? userId}`}
                                onClick={() => handleToggleUser(userId)}
                            >
                                ×
                            </button>
                        </span>
                    ))}
                </div>
            ) : null}

            <div className={memberPickerBox}>
                <div className={memberSearchRow}>
                    <input
                        id="kob-task-member-search"
                        type="search"
                        className={input}
                        value={searchText}
                        disabled={disabled}
                        placeholder="按昵称或 @username 筛选近期发言成员…"
                        onChange={handleSearchChange}
                    />
                </div>

                {membersQuery.isPending ? (
                    <p className={hint}>
                        <Spinner size="sm" label="正在加载群成员" /> 正在加载活跃成员…
                    </p>
                ) : membersQuery.isError ? (
                    <p className={hint}>暂时无法读取成员列表，可先保存任务稍后再编辑。</p>
                ) : filteredMembers.length === 0 ? (
                    <p className={hint}>
                        {members.length === 0 ? '暂无近期群成员记录（私聊无需 @ 成员）' : '没有匹配的成员'}
                    </p>
                ) : (
                    <div className={chipGroup} role="group" aria-label="可选成员列表">
                        {filteredMembers.map((member) => {
                            const selected = selectedIds.includes(member.userId);
                            const disablePick = disabled || (!selected && atLimit);
                            return (
                                <button
                                    key={member.userId}
                                    type="button"
                                    disabled={disablePick}
                                    aria-pressed={selected}
                                    className={joinClassNames(chip, selected && chipActive)}
                                    onClick={() => handleToggleUser(member.userId)}
                                >
                                    {member.displayName}
                                    {member.username !== null ? ` @${member.username}` : ''}
                                </button>
                            );
                        })}
                    </div>
                )}
            </div>
        </div>
    );
};
