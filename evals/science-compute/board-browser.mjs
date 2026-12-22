// Browser-only test fixture. Bundle actual React/Markdown/OpenUI from this checkout.
// Serve every byte in the isolated Playwright context; never open a user account.
import { build } from 'esbuild';
import { readFileSync, readdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const src = fileURLToPath(new URL('../../packages/web-react/src/',import.meta.url));

export async function bundle(assets = resolve(src, '../dist/assets')) {
  const files = new Map();
  const styles = readdirSync(assets).filter(f => /^styles-.*\.css$/.test(f));
  if (styles.length !== 1) throw new Error('Need the built web-react styles in ASSETS');
  const add = (name,contentType,body) => files.set(name,{ contentType,body });
  add('/styles.css','text/css',readFileSync(join(assets,styles[0])));
  for (const name of readdirSync(assets).filter(f=>f.endsWith('.woff2'))) {
    add('/assets/'+name,'font/woff2',readFileSync(join(assets,name)));
  }
  const result = await build({
    stdin: { loader:'tsx', resolveDir:src, contents:`
      import { createRoot } from 'react-dom/client';
      import { registerDomainViews } from './hooks/domainViews';
      import { ProjectScopeProvider } from './hooks/useProjectScope';
      import { ChatInteractionContext } from './lib/chat/tool/context';
      import { createMemoryAuthSession } from './lib/authSession';
      import Markdown from './components/MarkdownImpl';
      import { localProgram } from './components/iui/openui/program';
      import { library } from './components/iui/openui/library';
      window.compileBoard = source => localProgram(source,false,library.components).kind;
      registerDomainViews({ openui: () => import('./components/iui/openui/OpenUiBlock') });
      const root = createRoot(document.getElementById('root'));
      const auth = createMemoryAuthSession(() => {}, 'offline-only');
      const projects = [];
      window.renderBoard = (text, interactive) => root.render(
        <ProjectScopeProvider auth={interactive ? auth : null} chatProjects={projects}>
          <ChatInteractionContext.Provider value={interactive ? { sessionId:'science-local' } : { reason:'demo' }}>
            <main className="mx-auto max-w-3xl p-3 text-fg">
              <Markdown key={interactive ? 'edit':'view'}>{text}</Markdown>
            </main>
          </ChatInteractionContext.Provider>
        </ProjectScopeProvider>
      );
    ` },
    platform:'browser', format:'esm', bundle:true, write:false, splitting:true,
    target:'es2022', jsx:'automatic', logLevel:'silent', minify:true,
    // Worktree dependencies may come from different warm caches. React's
    // dispatcher must be shared between the host tree and the lazy SDK.
    alias:{
      'react':resolve(src,'../../../node_modules/react'),
      'react-dom':resolve(src,'../../../node_modules/react-dom'),
      '@openclaude/client-core':resolve(src,'../../client-core/src'),
    },
    define:{'process.env.NODE_ENV':'"production"','import.meta.env':'{"DEV":false,"PROD":true,"BASE_URL":"/"}'},
    loader:{ '.css':'empty', '.svg':'dataurl', '.woff2':'dataurl' },
    outdir:resolve(src,'../dist/science-fixture'),
  });
  for (const f of result.outputFiles) add('/'+basename(f.path),'text/javascript',Buffer.from(f.contents));
  if (!files.has('/stdin.js')) throw new Error('Missing entry module');
  add('/','text/html; charset=utf-8','<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">' +
    '<link rel="stylesheet" href="/styles.css"><body class="bg-bg"><div id="root" style="overflow:auto"></div>' +
    '<script type="module" src="/stdin.js"></script>');
  return files;
}
