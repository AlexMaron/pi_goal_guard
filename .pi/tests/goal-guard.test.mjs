import test from 'node:test';import assert from 'node:assert/strict';
import {advance,fresh,freeze,resume,decision,evidence,warningAt,submitAppeal,adjudicate,MODEL,SENIOR,judgePrompt} from '../lib/goal-guard.ts';
const o=[{role:'toolResult',id:'t1'},{role:'assistant',id:'a'}],d={action:'continue',advance:'no',approach:'implementation',next:'verify',reason:'test pending',estimate:[{work:'run suite',minutes:3}],refs:[]};
const first=()=>advance(fresh('acceptance','sess','leaf',0),d,o,100);
const response=(action,refs=['t1'])=>JSON.stringify({...d,action,refs,advance:'yes'});
test('senior reviewer can veto a false finish; two reviews cost one check',async()=>{
 const calls=[];const s=first();const n=await adjudicate(s,o,async model=>{calls.push(model);return response(model===MODEL?'done':'continue')},()=>500);
 assert.deepEqual(calls,[MODEL,SENIOR]);assert.equal(n.phase,'active');assert.equal(n.judge,SENIOR);assert.equal(n.deadline,s.deadline);assert.equal(n.checks,s.checks+1);assert.equal(n.trail.at(-1).routineProposal,'done');
 assert.match(judgePrompt(SENIOR),/старший судья/);
});
test('routine stays with primary reviewer; blocked and pivot go to senior review',async()=>{
 for(const [action,now,senior] of [['continue',200,false],['blocked',200,true],['pivot',200,true],['continue',190000,true]]){
  const calls=[];const n=await adjudicate(first(),o,async model=>{calls.push(model);return response(model===MODEL?action:'blocked')},()=>now);
  assert.deepEqual(calls,senior?[MODEL,SENIOR]:[MODEL]);assert.equal(n.judge,senior?SENIOR:MODEL);
 }
});
test('no fallback if senior unavailable or malformed; no approval without proof',async()=>{
 const s=first();for(const fail of [()=>{throw Error('missing')},()=>'{'])await assert.rejects(adjudicate(s,o,async m=>m===MODEL?response('done'):fail(),()=>200));
 assert.equal(s.checks,1);assert.equal(s.phase,'active');const n=await adjudicate(s,o,async()=>response('done',['a']),()=>200);assert.equal(n.phase,'blocked');
});
test('first extension goes to primary reviewer; repeat goes directly to senior review',async()=>{
 const calls=[];let s=submitAppeal({...first(),warned:true},appeal,[proof],140000);
 s=await adjudicate(s,[proof],async m=>{calls.push(m);return response('extend')},()=>150000);
 const p2={...proof,at:280000,id:'new',text:'9 passing'};
 s=submitAppeal({...s,warned:true},{...appeal,refs:['new']},[p2],281000);
 s=await adjudicate(s,[p2],async m=>{calls.push(m);return response('extend',['new'])},()=>282000);
 assert.deepEqual(calls,[MODEL,SENIOR]);assert.equal(s.extensions,2);assert.equal(s.trail.at(-1).route,'repeat_appeal');
});
test('stop freezes remaining time through reload; counters, evidence and extension survive',()=>{
 const s={...first(),checks:19,stalls:2,pivots:3,extended:true,used:['t1']};
 const paused=freeze(s,60100,'stop');assert.equal(paused.remainingMs,120000);
 assert.equal(freeze(paused,80000,'stop'),paused);
 const restored=resume(JSON.parse(JSON.stringify(paused)),3660100);
 assert.deepEqual(restored,{...s,deadline:3780100,pausedMs:3600000,note:'stop'});
 const again=resume(freeze(restored,3700100,'stop'),3800100);
 assert.equal(again.deadline-3800100,80000);assert.equal(again.pausedMs,3700000);
});
test('overdue stays due; no estimate stays unestimated; waiting resumes as waiting',()=>{
 assert.equal(resume(freeze(first(),210000,'stop'),500000).deadline,500000);
 assert.equal(resume(freeze(fresh('x','s','l',1),10,'stop'),100).deadline,0);
 assert.equal(resume(freeze({...first(),phase:'waiting'},101,'stop'),301).phase,'waiting');
 const done={...first(),phase:'done'};assert.equal(freeze(done,10,'stop'),done);
});
test('budget is estimated before work, not renewed by turn count or label change',()=>{let s=first();assert.equal(s.deadline,180100);s=advance(s,{...d,approach:'renamed'},o,1000);assert.equal(s.deadline,180100);assert.equal(s.approach,'implementation');const n=advance(s,{...d,action:'pivot',approach:'different API'},o,180101);assert.equal(n.last,'pivot');assert.equal(n.deadline,360101)});
const proof={id:'t1',at:130000,role:'toolResult',tool:'bash',text:'8 of 10 passed'};
const appeal={progress:'8 passing',delay:'two fixtures outdated',advantage:'reuse existing fixture',deliverable:'10 passing',minutes:2,refs:['t1']};
const grant={...d,advance:'yes',action:'extend',refs:['t1']};
test('one warning per budget; long windows warn three minutes early, short ones at 75%',()=>{
 assert.equal(warningAt(first()),135100);assert.equal(warningAt({...first(),windowMs:1800000,deadline:1800000}),1620000);
 assert.equal(warningAt({...first(),phase:'waiting'}),warningAt(first()));
 assert.equal(warningAt({...first(),warned:true}),Infinity);assert.equal(warningAt(freeze(first(),100,'paused')),Infinity);
});
test('a grant preserves remaining time and a repeat needs different progress',()=>{
 let s=submitAppeal({...first(),warned:true},appeal,[proof],140000);
 assert.equal(s.deadline,180100);assert.throws(()=>submitAppeal(s,appeal,[proof],140001));
 s=advance(s,grant,[proof],150000);assert.equal(s.deadline,300100);assert.equal(s.extensions,1);assert.equal(s.warned,false);
 assert.equal(s.trail.at(-1).grantedMs,120000);assert.equal(s.appeal,null);
 s={...s,warned:true};const a2={...appeal,refs:['t2']};const p2={...proof,id:'t2',at:280000};
 assert.throws(()=>submitAppeal(s,a2,[p2],281000));p2.text='9 of 10 passed';
 s=submitAppeal(s,a2,[p2],281000);s=advance(s,{...grant,refs:['t2'],estimate:[{work:'finish',minutes:1}]},[p2],290000);
 assert.equal(s.extensions,2);assert.equal(s.deadline,360100);assert.equal(s.stalls,0);
});
test('no fresh evidence, no approval or wrong references cannot buy time',()=>{
 const s={...first(),warned:true};assert.throws(()=>submitAppeal(first(),appeal,[proof],120000));
 for(const p of [{...proof,at:1},{...proof,error:true},{...proof,tool:'goal_guard_appeal'}])assert.throws(()=>submitAppeal(s,appeal,[p],140000));
 const a=submitAppeal(s,appeal,[proof],140000);
 for(const verdict of [{...grant,advance:'no'},{...grant,refs:[]},d])assert.equal(advance(a,verdict,[proof],150000).deadline,s.deadline);
 assert.equal(advance(s,grant,[proof],200000).phase,'blocked');
 assert.equal(advance(a,{...d,action:'pivot',approach:'other'},[proof],150000).extensions,0);
});
test('no completion on promises, nonexistent refs, or failed tools',()=>{assert.throws(()=>decision(JSON.stringify({...d,refs:['invented']}),o));for(const rows of [o,[{role:'toolResult',id:'a',error:true}]])assert.equal(advance(first(),{...d,action:'done',refs:['a']},rows,900).phase,'blocked');assert.equal(advance(first(),{...d,action:'done',refs:['t1']},o,900).phase,'done')});
test('reject malformed, no unlimited unproductive loops',()=>{assert.throws(()=>decision('{',o));let s=first();s=advance(s,d,o,200);s=advance(s,d,o,300);assert.equal(s.phase,'blocked')});
test('no prior task, binary or hidden reasoning in observations',()=>{const branch=[{id:'old',type:'message',message:{role:'user',content:'old'}},{id:'leaf'},{id:'x',type:'message',message:{role:'assistant',content:[{type:'thinking',thinking:'SECRET'},{type:'toolCall',name:'bash',arguments:{hidden:'SECRET'}},{type:'text',text:'ok'}]}}];const rows=evidence(branch,first());assert.equal(rows.length,1);assert(!JSON.stringify(rows).includes('SECRET'));assert.throws(()=>evidence(branch,{...first(),anchor:'missing'}))});
