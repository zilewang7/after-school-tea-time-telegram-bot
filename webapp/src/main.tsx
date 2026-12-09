import './styles/index.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { PanelApp, installChunkPreloadErrorRecovery } from './app';

installChunkPreloadErrorRecovery();

const rootElement = document.getElementById('root');
if (rootElement !== null) {
    createRoot(rootElement).render(
        <StrictMode>
            <PanelApp />
        </StrictMode>
    );
}
