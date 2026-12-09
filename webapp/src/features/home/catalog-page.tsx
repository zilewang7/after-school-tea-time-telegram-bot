import { useCallback, useMemo, useState, type ChangeEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { match } from 'ts-pattern';
import { describeReadError, isPanelApiError } from '../../api';
import type { ReferenceSkillItem, ReferenceSkillScope, ReferenceStickerItem } from '../../contracts';
import { useHost } from '../../host';
import { panelQueryKeys, usePanelApi } from '../../query';
import { copyPlainText, joinClassNames } from '../../shared';
import { Badge, Button, Card, EmptyState, ErrorState, MonoText, ScopeBadge, SectionHeader, Spinner } from '../../ui';
import {
    badgeRow,
    detailHeader,
    detailStack,
    loadingBox,
    noticeSuccess,
    packNote,
    page,
    searchInput,
    searchRow,
    skillButton,
    skillButtonActive,
    skillButtonHead,
    skillDesc,
    skillList,
    skillMeta,
    skillName,
    skillsSplit,
    specPreview,
    stickerEmoji,
    stickerGrid,
    stickerIndex,
    stickerLabel,
    stickerTile,
    stickerTileCopied,
    stickerTop,
    tabButton,
    tabButtonActive,
    tabRow,
    toolbar,
} from './catalog.module.css';

type CatalogTab = 'skills' | 'stickers';

const scopeLabelOf = (scope: ReferenceSkillScope): string =>
    match(scope)
        .with('all', () => '全部聊天')
        .with('group', () => '仅群聊')
        .with('private', () => '仅私聊')
        .exhaustive();

const formatStickerIndex = (packIndex: number): string => String(packIndex).padStart(2, '0');

/**
 * `/catalog`: read-only reference catalog displaying all repository `skills/`
 * specifications (applicable across chats) and the 72-sticker `ColorfulHachimi`
 * grid with keyword search and click-to-copy names.
 */
export const CatalogPage = () => {
    const host = useHost();
    const api = usePanelApi();
    const [activeTab, setActiveTab] = useState<CatalogTab>('skills');
    const [query, setQuery] = useState('');
    const [selectedSkillName, setSelectedSkillName] = useState<string | null>(null);
    const [copiedKey, setCopiedKey] = useState<string | null>(null);
    const [copyNotice, setCopyNotice] = useState<string | null>(null);

    const catalogQuery = useQuery({
        queryKey: panelQueryKeys.catalogReference(),
        queryFn: ({ signal }) => api.getCatalogReference(signal),
    });

    const normalizedQuery = query.trim().toLowerCase();

    const filteredSkills = useMemo<readonly ReferenceSkillItem[]>(() => {
        const list = catalogQuery.data?.skills ?? [];
        if (normalizedQuery === '') return list;
        return list.filter(
            (skill) =>
                skill.name.toLowerCase().includes(normalizedQuery) ||
                skill.description.toLowerCase().includes(normalizedQuery) ||
                skill.triggers.some((trigger) => trigger.toLowerCase().includes(normalizedQuery)) ||
                skill.requiredTools.some((tool) => tool.toLowerCase().includes(normalizedQuery))
        );
    }, [catalogQuery.data?.skills, normalizedQuery]);

    const filteredStickers = useMemo<readonly ReferenceStickerItem[]>(() => {
        const list = catalogQuery.data?.stickers ?? [];
        if (normalizedQuery === '') return list;
        return list.filter(
            (sticker) =>
                sticker.label.toLowerCase().includes(normalizedQuery) ||
                sticker.emoji.includes(normalizedQuery) ||
                String(sticker.packIndex) === normalizedQuery ||
                formatStickerIndex(sticker.packIndex) === normalizedQuery
        );
    }, [catalogQuery.data?.stickers, normalizedQuery]);

    const selectedSkill = useMemo<ReferenceSkillItem | null>(() => {
        if (filteredSkills.length === 0) return null;
        if (selectedSkillName !== null) {
            const matched = filteredSkills.find((item) => item.name === selectedSkillName);
            if (matched !== undefined) return matched;
        }
        return filteredSkills[0] ?? null;
    }, [filteredSkills, selectedSkillName]);

    const handleSearchChange = useCallback((event: ChangeEvent<HTMLInputElement>) => {
        setQuery(event.target.value);
    }, []);

    const handleClearSearch = useCallback(() => {
        setQuery('');
    }, []);

    const handleSwitchTab = useCallback(
        (next: CatalogTab) => {
            host.ui.haptic.selection();
            setActiveTab(next);
            setCopyNotice(null);
        },
        [host]
    );

    const handleCopy = useCallback(
        (key: string, text: string, label: string) => {
            void copyPlainText(text).then((ok) => {
                if (ok) {
                    host.ui.haptic.impact('light');
                    setCopiedKey(key);
                    setCopyNotice(`已复制：${label}`);
                }
            });
        },
        [host]
    );

    const handleRetry = useCallback(() => {
        void catalogQuery.refetch();
    }, [catalogQuery]);

    if (catalogQuery.isPending) {
        return (
            <div className={loadingBox}>
                <Spinner size="sm" label="正在加载能力图鉴" />
                <span>正在加载技能规范与贴纸图鉴…</span>
            </div>
        );
    }

    if (catalogQuery.isError) {
        const message = isPanelApiError(catalogQuery.error)
            ? describeReadError(catalogQuery.error)
            : '无法加载能力图鉴';
        return <ErrorState title="能力图鉴加载失败" message={message} onRetry={handleRetry} />;
    }

    const data = catalogQuery.data;

    return (
        <div className={page} data-testid="catalog-page">
            <SectionHeader
                title="技能与贴纸图鉴"
                subtitle={`查看模型可调用的 ${data.skills.length} 项技能规范与 ${data.stickerPackName} (${data.stickers.length} 张) 贴纸；这里不修改任何配置`}
                action={<ScopeBadge scope="personal" label="全局 · 只读" />}
            />

            <Card padding="sm">
                <div className={toolbar}>
                    <div className={tabRow} role="tablist" aria-label="图鉴分类">
                        <button
                            type="button"
                            role="tab"
                            aria-selected={activeTab === 'skills'}
                            className={joinClassNames(
                                tabButton,
                                activeTab === 'skills' && tabButtonActive
                            )}
                            onClick={() => handleSwitchTab('skills')}
                        >
                            技能规范 ({data.skills.length})
                        </button>
                        <button
                            type="button"
                            role="tab"
                            aria-selected={activeTab === 'stickers'}
                            className={joinClassNames(
                                tabButton,
                                activeTab === 'stickers' && tabButtonActive
                            )}
                            onClick={() => handleSwitchTab('stickers')}
                        >
                            贴纸图鉴 ({data.stickers.length})
                        </button>
                    </div>

                    <div className={searchRow}>
                        <input
                            type="search"
                            className={searchInput}
                            value={query}
                            placeholder={
                                activeTab === 'skills'
                                    ? '搜索技能名称、说明或所需工具…'
                                    : '搜索贴纸描述、编号（如 07）或 emoji…'
                            }
                            aria-label="搜索图鉴"
                            onChange={handleSearchChange}
                        />
                        {query !== '' ? (
                            <Button variant="ghost" size="sm" onClick={handleClearSearch}>
                                清空
                            </Button>
                        ) : null}
                    </div>
                </div>
            </Card>

            {copyNotice !== null ? (
                <p role="status" className={noticeSuccess}>
                    {copyNotice}
                </p>
            ) : null}

            {activeTab === 'skills' ? (
                filteredSkills.length === 0 ? (
                    <Card>
                        <EmptyState
                            title="未找到匹配的技能规范"
                            description="请尝试更换关键词，或清空搜索查看全部内置技能。"
                        />
                    </Card>
                ) : (
                    <div className={skillsSplit} data-testid="catalog-skills-panel">
                        <ul className={skillList} aria-label="技能目录">
                            {filteredSkills.map((skill) => {
                                const isActive = selectedSkill?.name === skill.name;
                                const toolsText =
                                    skill.requiredTools.length > 0
                                        ? `需要 ${skill.requiredTools.join(' + ')}`
                                        : '无额外工具门槛';
                                return (
                                    <li key={skill.name}>
                                        <button
                                            type="button"
                                            aria-pressed={isActive}
                                            className={joinClassNames(
                                                skillButton,
                                                isActive && skillButtonActive
                                            )}
                                            onClick={() => {
                                                host.ui.haptic.selection();
                                                setSelectedSkillName(skill.name);
                                            }}
                                        >
                                            <span className={skillButtonHead}>
                                                <span className={skillName}>{skill.name}</span>
                                                <span className={skillMeta}>v{skill.version}</span>
                                            </span>
                                            <p className={skillDesc}>{skill.description}</p>
                                            <span className={skillMeta}>
                                                {scopeLabelOf(skill.scope)} · {toolsText}
                                            </span>
                                        </button>
                                    </li>
                                );
                            })}
                        </ul>

                        {selectedSkill !== null ? (
                            <Card>
                                <div className={detailStack} data-testid="catalog-skill-detail">
                                    <div className={detailHeader}>
                                        <span className={skillName}>{selectedSkill.name}</span>
                                        <Button
                                            variant="secondary"
                                            size="sm"
                                            onClick={() =>
                                                handleCopy(
                                                    `skill:${selectedSkill.name}`,
                                                    selectedSkill.name,
                                                    selectedSkill.name
                                                )
                                            }
                                        >
                                            {copiedKey === `skill:${selectedSkill.name}`
                                                ? '已复制名称'
                                                : '复制技能名'}
                                        </Button>
                                    </div>

                                    <div className={badgeRow}>
                                        <Badge tone="neutral" mono>
                                            v{selectedSkill.version}
                                        </Badge>
                                        <Badge tone="accent">{scopeLabelOf(selectedSkill.scope)}</Badge>
                                        {selectedSkill.ownerOnly ? (
                                            <Badge tone="warning">仅机主</Badge>
                                        ) : null}
                                        {selectedSkill.triggers.map((trigger) => (
                                            <Badge key={trigger} tone="neutral" mono>
                                                {trigger}
                                            </Badge>
                                        ))}
                                    </div>

                                    <p className={skillDesc}>{selectedSkill.description}</p>

                                    <pre className={specPreview}>{selectedSkill.bodyPreview}</pre>
                                </div>
                            </Card>
                        ) : null}
                    </div>
                )
            ) : filteredStickers.length === 0 ? (
                <Card>
                    <EmptyState
                        title="未找到匹配的贴纸"
                        description="支持按中文描述、编号（如 07）或 emoji 检索。"
                    />
                </Card>
            ) : (
                <>
                    <p className={packNote}>
                        贴纸包 <MonoText>{data.stickerPackName}</MonoText> · 共{' '}
                        <MonoText>{data.stickers.length}</MonoText> 张 · 点击复制编号与名称，模型通过{' '}
                        <MonoText as="code">send_sticker</MonoText> 按编号发送。
                    </p>
                    <ul className={stickerGrid} data-testid="catalog-stickers-grid" aria-label="贴纸图鉴">
                        {filteredStickers.map((sticker) => {
                            const key = `sticker:${sticker.packIndex}`;
                            const code = formatStickerIndex(sticker.packIndex);
                            const copyValue = `${code}${sticker.label}`;
                            return (
                                <li key={sticker.packIndex}>
                                    <button
                                        type="button"
                                        className={joinClassNames(
                                            stickerTile,
                                            copiedKey === key && stickerTileCopied
                                        )}
                                        onClick={() => handleCopy(key, copyValue, copyValue)}
                                    >
                                        <span className={stickerTop}>
                                            <span className={stickerIndex}>#{code}</span>
                                        </span>
                                        <span className={stickerEmoji} aria-hidden="true">
                                            {sticker.emoji}
                                        </span>
                                        <span className={stickerLabel}>{sticker.label}</span>
                                    </button>
                                </li>
                            );
                        })}
                    </ul>
                </>
            )}
        </div>
    );
};
