// DataCat Plus client entry: registers the DataCat Plus provider, overlays, and Settings > Online section.
import datacatProvider, { setDatacatProviderSettings, migrateJanitoraiSettingsToServer } from './datacat-provider.js';
import {
    setDatacatBrowseSettings,
    setDatacatAccountLoggedIn,
    closePreviewModal,
    isPreviewOpen,
    clearCreatorFilter,
    isCreatorBannerOpen,
} from './datacat-browse.js';
import { settingsMarkup, bindSettings } from './settings-panel.js';
import {
    closeRestoreModal,
    isRestoreModalOpen,
    disposeRestoreModal,
} from './datacat-avatar-restore.js';
import { PROVIDER_ID } from './datacat-id.js';
import { closeDatacatFolderPicker, isDatacatFolderPickerOpen, setDatacatFolderPickerModalId } from './datacat-folder-picker.js';

let _settingsAbort = null;

export default {
    async init(ctx) {
        const { settings, CoreAPI } = ctx;

        setDatacatProviderSettings(settings);
        setDatacatBrowseSettings(settings);

        await ctx.providers.register(datacatProvider, {
            name: 'DataCat Plus',
            extNamespace: PROVIDER_ID,
            searchPrefixes: ['dcplus', 'dcp'],
            excludeTagKey: PROVIDER_ID,
            excludeInputPrefix: PROVIDER_ID,
            hosts: ['datacat.run'],
            icon: 'fa-solid fa-cat',
            // DataCat refuses its images to other sites' pages (403 by Referer); the server half fetches it
            iconUrl: datacatProvider.iconUrl,
            beta: true,
            // core's DataCat row carries one; DataCat is still a rough, changing API
            enableWarning: 'DataCat is an experimental source: its API is barebones and changes without notice, so some features (creator listings, search, extraction) may return incomplete results or fail.',
            avatarTap: { imgId: 'datacatCharAvatar', dataFull: true },
        });

        // an earlier build kept the JanitorAI login in settings; hand it to the server half once
        void migrateJanitoraiSettingsToServer().catch(() => {});

        // Register preview, creator banner, and avatar-restore overlays via the Sigma overlay ledger
        ctx.ui.addOverlay({ id: 'preview', close: closePreviewModal, visible: isPreviewOpen });
        ctx.ui.addOverlay({ id: 'creator-banner', close: clearCreatorFilter, visible: isCreatorBannerOpen });
        ctx.ui.addOverlay({ id: 'avatar-restore', close: closeRestoreModal, visible: isRestoreModalOpen });
        // the Add to Collection picker: it lies above the preview (z-index), so Escape and back close it first
        setDatacatFolderPickerModalId(ctx.ui.addOverlay({ id: 'folder-picker', close: closeDatacatFolderPicker, visible: isDatacatFolderPickerOpen }));

        // Settings > Online > DataCat Plus: CL's DataCat section, ported in settings-panel.js.
        // The host reuses `el` across renders, so each render gets a fresh root and a fresh signal.
        ctx.ui.addProviderSettingsSection(PROVIDER_ID, (el) => {
            if (_settingsAbort) _settingsAbort.abort();
            _settingsAbort = new AbortController();
            const root = document.createElement('div');
            root.innerHTML = settingsMarkup();
            el.innerHTML = '';
            el.appendChild(root);
            bindSettings(root, { settings, CoreAPI, signal: _settingsAbort.signal });
        }, { excludeTagsHint: 'Tags entered here are always left out of DataCat Plus results.' });
    },

    dispose() {
        if (_settingsAbort) {
            _settingsAbort.abort();
            _settingsAbort = null;
        }
        closeDatacatFolderPicker(); // also drops the phone-keyboard listeners
        closePreviewModal();
        clearCreatorFilter();
        disposeRestoreModal();
        setDatacatProviderSettings(null);
        setDatacatBrowseSettings(null);
        setDatacatAccountLoggedIn(false);
    },
};
