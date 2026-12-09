import './styles/index.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { PanelApp } from './app';

const rootElement = document.getElementById('root');
if (rootElement !== null) {
    createRoot(rootElement).render(
        <StrictMode>
            <PanelApp />
        </StrictMode>
    );
}
