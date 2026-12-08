import './styles/index.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { V2App } from './app';

const rootElement = document.getElementById('root');
if (rootElement !== null) {
    createRoot(rootElement).render(
        <StrictMode>
            <V2App />
        </StrictMode>
    );
}
