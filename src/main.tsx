import { createRoot } from 'react-dom/client';
import '@fontsource-variable/manrope/index.css';
import '@fontsource-variable/jetbrains-mono/index.css';
import './styles/base.css';
import './styles/layout.css';
import './styles/timeline.css';
import './styles/fileview.css';
import './styles/rebase.css';

import './styles/overview.css';
import './styles/changes.css';
import './styles/branches.css';
import './styles/collections.css';
import './styles/palette.css';
import './styles/landing.css';
import './styles/github.css';
import './styles/recovery.css';
import './styles/worktrees.css';
import './styles/settings.css';
import './styles/submodules.css';
import './styles/lfs.css';
import './styles/bisect.css';
import './styles/diff-window.css';


import App from './App';

createRoot(document.getElementById('root')!).render(<App />);
