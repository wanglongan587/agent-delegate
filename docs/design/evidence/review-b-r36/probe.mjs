// Run after the Web build, from repo root. No changes to sources or tests.
// Reuse compiled happy-dom fixtures, with mocked HTTP. Record observations, not approvals.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { derivePlanExecutionSpine } from '../../../../packages/web/dist/client/lib/stream-model.js';
import { deriveBlockedReason } from '../../../../packages/web/dist/client/lib/inbox-model.js';
const cwd = resolve('packages/web/dist');
const results = {};
function run(file, name, program) {
  const source = readFileSync(resolve(cwd, file + '.test.js'), 'utf8');
  const start = source.indexOf('afterEach(()');
  if (start < 0) throw Error('Fixture changed');
  const input = source.slice(0,start) + '\n' + program(source);
  const log = execFileSync(process.execPath, ['--input-type=module','-'], {
    cwd, input, encoding:'utf8', timeout: 20000,
  });
  const line = log.split(/\r?\n/).find(s => s.startsWith('RESULT '));
  if (!line) throw Error(log);
  results[name] = JSON.parse(line.slice(7));
}
run('step2b1-composer', 'composer', () => `
let release, abortCalls = 0;
setSharedApiClient(new ApiClient({
  baseUrl:'http://127.0.0.1:4123', getToken:()=> 'mock',
  fetchImpl: async url => {
    if (url.endsWith('/messages')) return new Promise(r => { release = r; });
    if (url.endsWith('/abort')) abortCalls++;
    return makeJsonResponse(200, { channelId:'ch_a',abortedRunIds:['run_1'],clearedQueueCount:1,status:'aborted' });
  }
}));
seedStores();
const dom = await createDomCtx();
const field = () => dom.container.querySelector('#composer-input');
try {
  await dom.render(createElement(CenterStream));
  await dom.setInputValue(field(), 'original');
  await dom.key(field(),'Enter');
  assert.ok(release);
  // App's assets branch unmounts CenterStream. Keep the same stores across that transition.
  await dom.render(createElement('div'));
  await dom.render(createElement(CenterStream));
  await dom.setInputValue(field(), 'keep this draft');
  const before = field().value;
  await act(async()=>{ release(makeJsonResponse(201,{message:makeUserMsg('ch_a',99,'original')})); await flushMicrotasks(40); });
  const after = field().value;
  await act(async()=>{ useChatStore.setState({activeRunIdsByChannel:{ch_a:['run_1']},queuedCountByChannel:{},queuedItemsByChannel:{}}); });
  const stop = dom.container.querySelector('.composer-primary-cta');
  assert.match(stop.textContent,/停止/);
  await dom.click(stop);
  console.log('RESULT '+JSON.stringify({before,after,unknownCount:{abortCalls,confirmation:!!document.querySelector('.modal-dialog')}}));
} finally { await dom.cleanup(); resetStores(); }
`);
run('step2b2-stream-room','subtask', source => {
  const part = source.slice(source.indexOf("it('ExecutionSpine"),source.indexOf("await dom.click(continueBtn);"));
  return "import { RightWorkbench } from './client/components/layout/RightWorkbench.js';\n" +
  part.slice(part.indexOf('async () => {')+13)
  .replace("createElement(LeftSidebar), createElement(CenterStream)", "createElement(LeftSidebar), createElement(CenterStream), createElement(RightWorkbench)")
  .replace(
    "if (url.endsWith('/api/subtasks/st_fail/continue')) {",
    "if (url.endsWith('/api/subtasks/st_fail/continue')) { await new Promise(()=>{});"
  ) + `
    const diffBtn=[...dom.container.querySelectorAll('[data-subtask-id="st_fail"] button')].find(b=>b.textContent.trim()==='变更');
    const start=calls.length;
    await dom.click(diffBtn);
    await act(async()=>{await new Promise(r=>setTimeout(r,400))});
    const diff={selected:usePlanStore.getState().selectedSubtaskId,requests:calls.slice(start).map(c=>c.url),pane:dom.container.querySelector('#diff-pane')?.textContent.slice(0,180)};
    await dom.click(continueBtn);
    await dom.click(continueBtn);
    console.log('RESULT '+JSON.stringify({diff,continueRequests:calls.filter(c=>c.url.endsWith('/api/subtasks/st_fail/continue')).length}));
  } finally { await dom.cleanup(); }
  `;
});
run('step2b3-inbox-approvals','approvals', () => `
const requests = ['first','second'].map((id,i)=>({
  requestId:id,runId:'run_'+id,sessionId:'s',workspaceId:'ws_a',channelId:'ch_a1',
  subtaskId:'st_await_1',agentId:'ag_worker',toolName:'write_file',category:'edit',
  description:'request '+id,targetPaths:['tests/'+id+'.ts'],status:'pending',decision:null,
  createdAt:new Date(Date.now()-60000+i*1000).toISOString(),resolvedAt:null
}));
const posts = [];
seedBaseApp(new ApiClient({baseUrl:'http://127.0.0.1:4123',getToken:()=> 'mock',
 fetchImpl:makeCommonApiHandler({permissions:()=>requests,onCustom:async(url,init)=>{
   if(url.endsWith('/steer'))return makeJsonResponse(200,{ok:true,mode:'abort_resume'});
   if(url.endsWith('/resolve')){
     posts.push([url.split('/').at(-2), JSON.parse(init.body).decision]);
     return makeJsonResponse(posts.length===1 ? 200 : 409,{ok:posts.length===1});
   }
   if(posts.length && url.includes('/api/permissions')) throw new ApiClientError(503,'UNAVAILABLE','permissions unavailable');
   return null;
 }})
}));
useAppStore.setState({pendingPermissions:requests});
const dom=await createDomCtx();
const scrolls=[];
dom.window.HTMLElement.prototype.scrollIntoView=function(){if(this.dataset.requestId)scrolls.push(this.dataset.requestId)};
try {
  dom.window.localStorage.setItem('ad:last-active-at',new Date(Date.now()-45*60000).toISOString());
  await dom.render(createElement(App));
  const refresh = async()=>act(async()=>{await useInboxStore.getState().refresh();await flushMicrotasks(60)});
  await refresh();
  const banner=dom.container.querySelector('[data-act=away-dismiss]');
  assert.ok(banner);
  await dom.click(banner);
  const briefAfterDismiss=!!useInboxStore.getState().brief;
  await refresh();
  const briefAfterRefresh=useInboxStore.getState().brief?.lines;
  await act(async()=>{await useInboxStore.getState().steer('ch_a1','new direction')});
  const steerMessage=useAppStore.getState().notifications.find(n=>n.title.includes('插话') || n.title.includes('续跑'));
  await dom.click(dom.container.querySelector('.composer-role-trigger'));
  await dom.key(dom.window,'k',{ctrlKey:true});
  const overlays=()=>({role:!!dom.container.querySelector('.composer-role-menu'),commands:!!dom.container.querySelector('#cmd-palette-input')});
  const beforeEsc=overlays();
  await dom.key(document.activeElement,'Escape');
  const afterEsc=overlays();
  if (afterEsc.role || afterEsc.commands) await dom.key(document.activeElement,'Escape');
  const inlineReason=dom.container.querySelector('.perm-surface .why')?.textContent;
  const initialScrolls=scrolls.splice(0);
  await dom.click(dom.container.querySelector('#btn-sidebar-attend'));
  const option=[...dom.container.querySelectorAll('.palette-item')].find(el=>el.textContent.includes('request first'));
  assert.ok(option);
  await dom.click(option);
  const navigation={initialScrolls,select:'first',scrolls:[...scrolls],focused:document.activeElement.closest('[data-request-id]')?.dataset.requestId??null,drawer:useInboxStore.getState().focusedCardId};
  await act(async()=>{useInboxStore.getState().openTodoDrawer('permission:first');await flushMicrotasks(60)});
  const button=()=>dom.container.querySelector('[data-act=perm-allow-once]');
  assert.ok(button());
  await dom.click(button());
  await act(async()=>{await flushMicrotasks(100)});
  const refreshError=useInboxStore.getState().error;
  const stillEnabled=!!button()&&!button().disabled;
  if(stillEnabled)await dom.click(button());
  console.log('RESULT '+JSON.stringify({briefAfterDismiss,briefAfterRefresh,steerReply:'abort_resume',steerMessage:steerMessage?.message,beforeEsc,afterEsc,inlineReason,navigation,refreshError,stillEnabled,posts}));
} finally { await dom.cleanup(); resetAllStores(); }
`);
results.parallel = derivePlanExecutionSpine({status:'running', title:'plan'},[
  {status:'awaiting_review',title:'A'},{status:'running',title:'B'}
]);
results.pathLabel = deriveBlockedReason(['packages/core/tests/parser-boundary.test.ts'],['packages/core/src/**']);
console.log(JSON.stringify(results,null,2));
