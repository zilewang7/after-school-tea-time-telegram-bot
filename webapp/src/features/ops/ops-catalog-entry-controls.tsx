import { useCallback, useState } from 'react';
import type { ModelCatalogEntryView, ModelCatalogPriceOverrideInput } from '../../contracts';
import { Button, Toggle } from '../../ui';
import { controlsRow, controlsToggle } from './ops-catalog-editor.module.css';
import { OpsPriceOverrideEditor } from './ops-price-override-editor';
import { banner, bannerDanger, bannerSuccess, stackSm } from './ops-shared.module.css';
import { useCatalogEntryPatch } from './use-catalog-entry-patch';

export interface OpsCatalogEntryControlsProps {
    readonly entry: ModelCatalogEntryView;
}

/** Inline owner controls on a catalog card: menu `enabled` switch and manual price override. */
export const OpsCatalogEntryControls = ({ entry }: OpsCatalogEntryControlsProps) => {
    const patch = useCatalogEntryPatch(entry);
    const [editorOpen, setEditorOpen] = useState(false);
    const { setEnabled, savePriceOverride, clearError } = patch;

    const handleToggle = useCallback(
        (next: boolean) => {
            void setEnabled(next);
        },
        [setEnabled]
    );

    const handleOpenEditor = useCallback(() => {
        clearError();
        setEditorOpen(true);
    }, [clearError]);
    const handleCloseEditor = useCallback(() => setEditorOpen(false), []);

    const handleSave = useCallback(
        (priceOverride: ModelCatalogPriceOverrideInput) => {
            void savePriceOverride(priceOverride).then((saved) => {
                if (saved) setEditorOpen(false);
            });
        },
        [savePriceOverride]
    );

    const result = patch.lastResult;

    return (
        <div className={stackSm}>
            <div className={controlsRow}>
                <Toggle
                    className={controlsToggle}
                    checked={entry.enabled}
                    pending={patch.togglePending}
                    label="出现在模型菜单"
                    description={entry.enabled ? '已启用 · 群和树可以选它' : '已停用 · 仅保留为参考行'}
                    onChange={handleToggle}
                />
                {editorOpen ? null : (
                    <Button variant="secondary" size="sm" onClick={handleOpenEditor}>
                        改价
                    </Button>
                )}
            </div>
            {editorOpen ? (
                <OpsPriceOverrideEditor
                    modelId={entry.id}
                    pricing={entry.pricing}
                    pending={patch.pricePending}
                    onSave={handleSave}
                    onCancel={handleCloseEditor}
                />
            ) : null}
            {patch.errorMessage !== null ? (
                <div role="alert" className={`${banner} ${bannerDanger}`}>
                    <span>{patch.errorMessage}</span>
                </div>
            ) : null}
            {result !== null && patch.errorMessage === null ? (
                <div role="status" className={`${banner} ${bannerSuccess}`}>
                    <span>
                        {result.priceUpdated ? '手工价已生效' : '已保存'} · 价格表 {result.priceTableVersion} · 目录{' '}
                        {result.catalogVersion}
                    </span>
                </div>
            ) : null}
        </div>
    );
};
