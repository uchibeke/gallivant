import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { makeTick } from '../lib/tick.mjs';
import { completionPolicy, completionView, coordinatorEntryActive } from '../lib/task_completion.mjs';
import { selectReviewPolicy } from '../lib/review_policy.mjs';
import { CONFIG, at, makeClock, fakeGh, fakeRunner, fakeGit, fakeNotify, seededState, prFixture, review, checkRun, silentLog, STATES, GOOD_PRD, fakeCredential, fakeIdentity } from './helpers.mjs';
const receipt='\n```work-attestations\n'+JSON.stringify({task_id:'widget/widget-export',output_type:'code',summary:'Added a CSV export endpoint and button, with unit tests for three rows and the empty state, verified by npm test and npm run lint locally.',criteria_attestations:[{criterion_id:'ac-1',met:true,evidence:'src/export/csv.test.ts exports three rows'},{criterion_id:'ac-2',met:true,evidence:'src/export/Button.tsx disables empty export'}]})+'\n```\n';
function world(t){
 const {home,state,id}=seededState({task:{id:'task-fixture',completion:completionPolicy({target:'integrated'})},reviewPolicy:selectReviewPolicy(CONFIG,'acme/widget')});
 t.after(()=>rmSync(home,{recursive:true,force:true}));
 const clock=makeClock();clock.advance(5);
 const gh=fakeGh({pr:prFixture({body:'Adds export.\n'+receipt,statusCheckRollup:[checkRun({name:'test',conclusion:'SUCCESS'})]}),reviews:[review({id:2,by:'chatgpt-codex-connector[bot]',bot:true,at:at(3),body:'**Reviewed commit:** `a1b2c3d`'})]});
 const runner=fakeRunner(clock);const deps={config:{...CONFIG,deliverable:{...CONFIG.deliverable,evaluator:'local'}},state,gh,git:fakeGit(),notify:fakeNotify(),log:silentLog,clock,ownLogin:'me',runnerFor:()=>runner,readPrd:()=>GOOD_PRD,credential:fakeCredential(),identity:fakeIdentity()};
 return {state,id,gh,clock,runner,deps,tick:makeTick(deps),entry:()=>state.get(id)};
}
async function ready(w){for(let i=0;i<5&&w.entry().state!==STATES.ready;i++){w.clock.advance(1);w.gh.data.reviews.push(review({id:20+i,by:'chatgpt-codex-connector[bot]',bot:true,at:new Date(w.clock.now()).toISOString(),body:'**Reviewed commit:** `a1b2c3d`'}));await w.tick.tick();}assert.equal(w.entry().state,STATES.ready,JSON.stringify({reason:w.entry().reason}));}
function merged(w){Object.assign(w.gh.data.pr,{state:'MERGED',mergedAt:new Date(w.clock.now()+1000).toISOString(),mergeCommit:{oid:'merge-sha'}});w.clock.advance(2);}
function oldCloseout(w){
 const pr=w.gh.data.pr,e=w.entry();const terminal={adapter:'github-pull-request',state:'MERGED',repository:e.repo,pr:e.pr,head:pr.headRefOid,base:pr.baseRefName,observedAt:at(7),mergedAt:pr.mergedAt,mergeCommit:pr.mergeCommit.oid};
 w.state.update(w.id,{state:STATES.done,completionEvidence:{...e.completionEvidence,terminal,integration:{...terminal,qualified:false,reason:'Integration was observed after checks, reviewer feedback or public delivery evidence changed.'}}});
}
test('external exact-head review can qualify an additional passing check at merge',async t=>{
 const w=world(t);await ready(w);assert.equal(w.entry().state,STATES.ready);
 w.gh.data.pr.statusCheckRollup.push(checkRun({name:'extra integrity',conclusion:'SUCCESS'}));merged(w);await w.tick.tick();
 assert.equal(completionView(null,w.entry()).status,'fulfilled');assert.equal(w.runner.started.length,0);
});
test('retained premerge readiness receives one observation-only reconciliation after old closeout',async t=>{
 const w=world(t);await ready(w);const delivery=structuredClone(w.entry().completionEvidence.delivery);
 w.gh.data.pr.statusCheckRollup.push(checkRun({name:'extra integrity',conclusion:'SUCCESS'}));merged(w);oldCloseout(w);
 assert.equal(coordinatorEntryActive(w.entry()),true);await w.tick.tick();
 assert.equal(completionView(null,w.entry()).status,'fulfilled');assert.deepEqual(w.entry().completionEvidence.delivery,delivery);assert.equal(w.runner.started.length,0);assert.equal(coordinatorEntryActive(w.entry()),false);
});
for(const bad of ['failed check','pending check','receipt','head','base','base commit','replaced check','lost review','new finding','no gate','denied gate','wrong gate source','invalidated','early merge'])test('reconciliation cannot bless '+bad,async t=>{
 const w=world(t);await ready(w);merged(w);oldCloseout(w);
 if(bad==='failed check')w.gh.data.pr.statusCheckRollup=[checkRun({name:'test',conclusion:'FAILURE'})];
 if(bad==='pending check')w.gh.data.pr.statusCheckRollup=[checkRun({name:'test',status:'IN_PROGRESS',conclusion:null})];
 if(bad==='receipt'){const before=w.gh.data.pr.body;w.gh.data.pr.body=before.replace(/"met":\s*true/,'"met":false');assert.notEqual(w.gh.data.pr.body,before);}
 if(bad==='head')w.gh.data.pr.headRefOid='other-head';
 if(bad==='base')w.gh.data.pr.baseRefName='other-base';
 if(bad==='base commit')w.gh.data.pr.baseRefOid='changed-base-commit';
 if(bad==='replaced check')w.gh.data.pr.statusCheckRollup=[checkRun({name:'other check',conclusion:'SUCCESS'})];
 if(bad==='lost review')w.gh.data.reviews=[];
 if(bad==='new finding')w.gh.data.reviews.push(review({id:9,by:'chatgpt-codex-connector[bot]',bot:true,at:at(6),state:'CHANGES_REQUESTED',body:'Fix regression'}));
 if(bad==='no gate')w.state.update(w.id,{completionEvidence:{...w.entry().completionEvidence,delivery:undefined}});
 if(bad==='denied gate')w.state.update(w.id,{completionEvidence:{...w.entry().completionEvidence,delivery:{...w.entry().completionEvidence.delivery,gate:{allow:false,source:'aport',decisionId:'denied'}}}});
 if(bad==='wrong gate source')w.deps.config.deliverable.evaluator='aport';
 if(bad==='invalidated')w.state.update(w.id,{completionEvidence:{...w.entry().completionEvidence,delivery:{...w.entry().completionEvidence.delivery,invalidatedAt:at(6)}}});
 if(bad==='early merge')w.gh.data.pr.mergedAt=at(4);
 await w.tick.tick();assert.equal(completionView(null,w.entry()).status,'unverified');assert.equal(w.runner.started.length,0);
 if(['failed check','pending check','receipt','base commit','replaced check'].includes(bad)){assert.equal(coordinatorEntryActive(w.entry()),false);w.gh.prView=async()=>assert.fail('failed reconciliation must not poll indefinitely');await w.tick.tick();}
});


test('retained host timeouts respect the existing observation cadence', async t => {
  const w = world(t); await ready(w); merged(w); oldCloseout(w);
  let reads = 0;
  w.gh.prView = async () => { reads++; throw Object.assign(new Error('fixture timeout'), { code: 'ETIMEDOUT' }); };
  await w.tick.tick(); await w.tick.tick(); await w.tick.tick();
  assert.equal(reads, 1, 'same-clock ticks must not repeat a failed host read');
  w.clock.advance((CONFIG.poll_seconds - 1) / 60); await w.tick.tick(); assert.equal(reads, 1);
  w.clock.advance(1 / 60); await w.tick.tick(); assert.equal(reads, 2, 'the next normal observation may retry');
  assert.equal(w.runner.started.length, 0);
});
