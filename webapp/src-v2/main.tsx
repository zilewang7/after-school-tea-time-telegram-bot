import './styles/index.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { V2ShellApp } from './app';

const rootElement = document.getElementById('root');
if (rootElement !== null) {
    createRoot(rootElement).render(
        <StrictMode>
            <V2ShellApp />
        </StrictMode>
    );
}
