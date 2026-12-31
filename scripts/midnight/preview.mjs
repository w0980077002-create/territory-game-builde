// Isolated preview. No URL, key, account or data from a deployed environment.
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

export async function serve(handler,players){
  const entry = `
import {createRoot} from 'react-dom/client';
import {LanguageProvider} from '@/game/i18n';
import {HomeScreen} from '@/components/HomeScreen';
import {useGame} from '@/game/actions';
import '@/index.css';
import '@/components/ui/woodenPlaque.css';
import '@/components/ui/vikingScreenSkin.css';
import '@/components/ui/territoryOakUnified.css';
import '@/components/ui/oakScreens.css';
const i=Number(new URLSearchParams(location.search).get('fixture')||0);
const user={id:${JSON.stringify(players)}[i],displayName:'Watch',telegramId:null,photoUrl:null};
const noop=()=>{};
if(i>=5){const state=useGame.get();useGame.set({...state,totalBattlesWon:245,player:{...state.player,level:26}})}
window.inspectGame=()=>JSON.stringify(useGame.get());
createRoot(document.getElementById('root')).render(<LanguageProvider>
  <div style={{height:"100dvh"}} className="territory-shell relative overflow-hidden max-w-md mx-auto flex flex-col">
   <main className="territory-screen min-h-0 min-w-0 territory-city-screen overflow-y-auto overflow-x-hidden flex-1">
    <HomeScreen user={user} questAlerts={{count:0,newCount:0,readyCount:0}} saveStatus="saved"
      onOpen={noop} onBattle={noop} onInventory={noop} notify={noop} onLocked={noop}/>
   </main><div className="h-16 shrink-0"/>
  </div></LanguageProvider>);`;
  const api='/functions/v1/midnight-2027';
  const server=await createServer({
    configFile:false,envFile:false,envDir:false,
    resolve:{alias:{'@':resolve('src')}},
    server:{host:'127.0.0.1',port:18927,strictPort:true,open:false,cors:false},
    define:{
      'import.meta.env.VITE_SUPABASE_URL':JSON.stringify('http://127.0.0.1:18927'),
      'import.meta.env.VITE_SUPABASE_ANON_KEY':JSON.stringify('local-anon'),
      'import.meta.env.VITE_MIDNIGHT_2027':JSON.stringify('preview'),
    },
    plugins:[react(),{
      name:'midnight-lab',
      resolveId(id){if(id==='/winter-entry.tsx')return resolve('winter-entry.tsx')},
      load(id){if(id===resolve('winter-entry.tsx'))return entry},
      configureServer(vite){
        vite.middlewares.use(async(req,res,next)=>{
          const url=new URL(req.url,'http://127.0.0.1:18927');
          if(url.pathname==='/'){
            const i=Number(url.searchParams.get('fixture')||0);
            if(!players[i]){res.statusCode=404;res.end();return;}
            const session={user:{id:players[i]},access_token:'fixture-'+i,refresh_token:'fixture',expires_at:Math.floor(Date.now()/1000)+3600};
            res.setHeader('Content-Type','text/html; charset=utf-8');
            res.end(await vite.transformIndexHtml('/',`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
            <body><div id="root"></div><script>localStorage.setItem('sb-127-auth-token',JSON.stringify(${JSON.stringify(session)}))</script>
            <script type="module" src="/winter-entry.tsx"></script></body></html>`));return;
          }
          if(url.pathname===api){
            let body='';for await(const chunk of req)body+=chunk;
            const result=await handler(new Request(url,{method:'POST',headers:req.headers,body}));
            res.statusCode=result.status;res.setHeader('Content-Type','application/json');
            res.end(await result.text());return;
          }
          if(/^\/(rest|auth|functions|realtime)\//.test(url.pathname)){res.statusCode=503;res.end('{}');return;}
          next();
        });
      }
    }]
  });
  await server.listen();server.printUrls();
}
