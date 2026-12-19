import test from 'node:test';
import assert from 'node:assert/strict';
import {fresh,adjudicate,freeze,resume,advance,MODEL,SENIOR,warningAt,consult,eligible} from '../lib/goal-guard.ts';
import {initTree,scope,validatePlan,describe,parseStart,acceptPlan,availableTools} from '../lib/goal-tree.ts';
const min=60000;
const task=(name,minutes)=>({name,minutes,criterion:'verify '+name});
const plan={minutes:150,criterion:'result',stages:[{...task('one',30),tasks:[task('a',10),task('b',15)]},{...task('two',100),tasks:[task('c',90)]}]};
const init=()=>initTree(fresh('goal','s','id',0),plan,0);
test('only explicit leading flags; worker must respect requested budget',()=>{
 assert.deepEqual(parseStart('start --all-permissions --minutes 150 demo'),{goal:'demo',limitMinutes:150,allPermissions:true});
 assert.equal(parseStart('start demo --all-permissions').allPermissions,false);
 for(const input of ['start --all-permissions --all-permissions g','start --minutes 0 g','start --all-permissions','start --minutes 1441 g'])assert.throws(()=>parseStart(input));
 const s={...fresh('g','s','id',0),planning:{limitMinutes:150}};
 assert.throws(()=>acceptPlan(s,{...plan,minutes:151},1));
 const n=acceptPlan(s,plan,100);assert.equal(n.author,'session');assert.equal(n.tree.goalEnd,150*min);assert.throws(()=>acceptPlan(n,plan,200));
});
const row=id=>({id,tool:'bash',role:'toolResult',at:1,text:'evidence '+id});
const vote=(gate,id,action='done')=>({action,gate,advance:'yes',refs:[id],reason:'receipt',next:'test',approach:'different',estimate:[{work:'estimate',minutes:12}],stageAccepted:true,goalAccepted:true});
const review=(s,gate,id,now)=>adjudicate(s,[row(id)],async()=>JSON.stringify(vote(gate,id)),()=>now);
const answer={current:'not enough time',alternatives:'try other engine',means:'current tools'};
test('early problem → discussion → fresh evidence → time; no proof from guard tools',async()=>{
 const rows=[row('x'),{...row('f'),tool:'goal_guard_reply'}];
 const s=await adjudicate(init(),rows,async()=>JSON.stringify({...vote('1.1','x','continue'),askExecutor:true}),()=>min);
 assert.equal(s.last,'question');assert.equal(eligible(s,rows).length,1);
 const appeal={progress:'one',delay:'two',advantage:'three',deliverable:'four',minutes:3,refs:['x']};
 assert.throws(()=>consult(s,{...answer,choice:'continue',appeal:{...appeal,refs:['f']}},rows,min));
 const a=consult(s,{...answer,choice:'continue',appeal},rows,min);
 const n=await adjudicate(a,rows,async m=>{assert.equal(m,MODEL);return JSON.stringify(vote('1.1','x','extend'))},()=>2*min);
 assert.equal(n.deadline,13*min);assert.equal(n.consultation,null);assert.equal(n.trail.at(-1).consultation.choice,'continue');
});
test('temporary activation requires flag, available name and exact senior approval',async()=>{
 const s={...init(),problem:'missing tool'},a={...answer,choice:'access',tool:'optional'};
 const all=['hidden','direct','model-only','codemode','deferred'].map(exposure=>({name:exposure,exposure}));
 assert.deepEqual(availableTools(s,all,[]),[]);assert.throws(()=>consult(s,a,[],1,['optional']));
 const enabled={...s,allPermissions:true};assert.deepEqual(availableTools(enabled,all,['direct']),['model-only']);
 const req=consult(enabled,a,[],1,['optional']);
 for(const approvedTool of ['optional','other',undefined]){
  const n=await adjudicate(req,[row('x')],async m=>{assert.equal(m,SENIOR);return JSON.stringify({...vote('1.1','x','continue'),approvedTool})},()=>2,['optional']);
  assert.equal(n.grant,approvedTool==='optional'?'optional':null);
 }
});
test('synthetic hierarchy keeps unassigned goal reserve and a long task intact',()=>{
 const t=init();assert.equal(scope(t).goalReserveMs,20*min);assert.equal(t.tree.plan.stages[1].tasks[0].minutes,90);
 assert.throws(()=>validatePlan({...plan,minutes:120}));assert.throws(()=>validatePlan({...plan,stages:[{...plan.stages[0],minutes:5}]}));
});
test('exactly one gate per review; long task gets 90 min, checkpoints every ten min',async()=>{
 let s=init();assert.equal(s.deadline,10*min);assert.equal(scope(s).gate,'1.1');
 s=await review(s,'1.1','a',5*min);assert.equal(s.last,'task_done');assert.equal(s.tree.stageEnd,30*min);assert.equal(s.deadline,20*min);
 s=await review(s,'1.2','b',12*min);assert.equal(s.last,'stage_done');assert.equal(s.deadline,102*min);assert.equal(s.tree.stageEnd,112*min);assert.equal(s.tree.goalEnd,150*min);assert.equal(s.tree.checkAt,22*min);assert.equal(warningAt(s),99*min);
 const mid=advance(s,vote('2.1','mid','continue'),[row('mid')],22*min);assert.equal(mid.deadline,s.deadline);assert.equal(mid.tree.checkAt,32*min);
 assert.match(describe(mid),/2\.1/);s=await review(mid,'2.1','c',94*min);assert.equal(s.phase,'done');assert.equal(s.judge,SENIOR);assert.equal(s.tree.completed.length,3);
});
test('no skipping, reused proof, or completion without parent acceptance',async()=>{
 const s=await review(init(),'1.1','a',1000);
 assert.equal((await review(s,'2.1','b',2000)).phase,'blocked');assert.equal((await review(s,'1.2','a',2000)).phase,'blocked');
 assert.equal(advance(s,{...vote('1.2','b'),stageAccepted:false},[row('b')],2000).phase,'blocked');
 const f=await review(s,'1.2','b',2000);assert.equal(advance(f,{...vote('2.1','c'),goalAccepted:false},[row('c')],3000).phase,'blocked');
});
test('pivot never resets deadlines; stop freezes all budgets and checkpoint',()=>{
 const s=init(), n=advance(s,vote('1.1','x','pivot'),[row('x')],4*min);assert.equal(n.deadline,s.deadline);assert.equal(n.tree.stageEnd,s.tree.stageEnd);assert.equal(n.tree.goalEnd,s.tree.goalEnd);
 const r=resume(JSON.parse(JSON.stringify(freeze(n,5*min,'pause'))),65*min);
 for(const k of ['stageEnd','goalEnd','checkAt'])assert.equal(r.tree[k],n.tree[k]+60*min);assert.equal(r.deadline,70*min);
 assert.equal(advance(n,vote('1.1','p','continue'),[row('p')],11*min).phase,'blocked');
});
test('parent reserve needs senior review, protects later stages and never changes root',async()=>{
 const s={...init(),warned:true,appeal:{minutes:8,refs:['x']}};const calls=[];
 const n=await adjudicate(s,[row('x')],async m=>{calls.push(m);return JSON.stringify(vote('1.1','x','extend'))},()=>9*min);
 assert.deepEqual(calls,[SENIOR]);assert.equal(n.deadline,18*min);assert.equal(n.tree.stageEnd,33*min);assert.equal(n.tree.goalEnd,150*min);
 const small={...s,appeal:{minutes:3,refs:['x']}};
 const m=await adjudicate(small,[row('x')],async judge=>{assert.equal(judge,MODEL);return JSON.stringify(vote('1.1','x','extend'))},()=>9*min);
 assert.equal(m.deadline,13*min);assert.equal(m.tree.stageEnd,30*min);
});
