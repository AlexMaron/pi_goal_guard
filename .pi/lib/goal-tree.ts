// Durable, ordered goal → stage → task budgets. No Pi or project dependencies.
const MIN=60000;
const text=(x,max)=>typeof x==='string'&&x.trim()&&x.length<=max;
const minutes=x=>Number.isInteger(x)&&x>=1&&x<=1440;
const total=xs=>xs.reduce((sum,x)=>sum+x.minutes,0);
export function validatePlan(plan){
  if(!plan||!minutes(plan.minutes)||!text(plan.criterion,1000)||!Array.isArray(plan.stages)||
    !plan.stages.length||plan.stages.length>12)throw Error('Некорректный бюджет или критерий цели');
  let tasks=0;
  const node=x=>x&&text(x.name,140)&&text(x.criterion,500)&&minutes(x.minutes);
  for(const stage of plan.stages){
    if(!node(stage)||!Array.isArray(stage.tasks)||!stage.tasks.length||!stage.tasks.every(node)||
      total(stage.tasks)>stage.minutes)throw Error('Некорректный этап или сумма задач превышает его бюджет');
    tasks+=stage.tasks.length;
  }
  if(tasks>24||total(plan.stages)>plan.minutes)throw Error('Не более 24 задач; сумма этапов не должна превышать бюджет цели');
  const pick=({name,criterion,minutes})=>({name,criterion,minutes});
  return {criterion:plan.criterion,minutes:plan.minutes,stages:plan.stages.map(s=>({...pick(s),tasks:s.tasks.map(pick)}))};
}
export function initTree(s,raw,now){
  const plan=validatePlan(raw);
  const tree={plan,stage:0,task:0,goalEnd:s.started+(s.pausedMs||0)+plan.minutes*MIN,completed:[]};
  return beginTask({...s,tree,planning:null},now,true);
}
function beginTask(s,now,newStage){
  const tree={...s.tree};const stage=tree.plan.stages[tree.stage],task=stage.tasks[tree.task];
  if(newStage)tree.stageEnd=Math.min(tree.goalEnd,now+stage.minutes*MIN);
  tree.taskStart=now;tree.checkAt=now+10*MIN;
  const deadline=Math.min(tree.stageEnd,now+task.minutes*MIN);
  return {...s,tree,deadline,budget:task.minutes*MIN,approach:task.name,windowMs:Math.max(0,deadline-now),
    windowStart:now,phase:'active',warned:false,extended:false,extensions:0,appeal:null,stalls:0,
    next:`${task.name}. Критерий: ${task.criterion}`};
}
export function scope(s){
  if(!s.tree)return null;
  const {plan,stage:i,task:j,completed,goalEnd,stageEnd,taskStart,checkAt}=s.tree;
  const stage=plan.stages[i],task=stage.tasks[j];
  const stageLast=j+1===stage.tasks.length;
  const reserve=Math.max(0,goalEnd-stageEnd-total(plan.stages.slice(i+1))*MIN);
  const slack=Math.max(0,stageEnd-s.deadline-total(stage.tasks.slice(j+1))*MIN);
  return {gate:`${i+1}.${j+1}`,goalCriterion:plan.criterion,goalEnd,stageEnd,taskEnd:s.deadline,taskStart,checkAt,
    stage:{name:stage.name,criterion:stage.criterion,minutes:stage.minutes},task,stageLast,goalLast:stageLast&&i+1===plan.stages.length,
    stageSlackMs:slack,goalReserveMs:reserve,completed};
}
export function describe(s){
  const g=scope(s);if(!g)return '';
  const clock=t=>new Date(t).toLocaleTimeString();
  return `Этап ${s.tree.stage+1}/${s.tree.plan.stages.length}: ${g.stage.name} · ${g.stage.criterion}\nЗадача ${g.gate}: ${g.task.name} · ${g.task.criterion}\nЦель: ${g.goalCriterion}\n`+
    (s.phase==='paused'?`Остаток этапа / цели: ${[g.stageEnd,g.goalEnd].map(t=>Math.max(0,Math.ceil((t-s.pausedAt)/MIN))).join(' / ')} мин`:
    `Срок задачи / этапа / цели: ${[s.deadline,g.stageEnd,g.goalEnd].map(clock).join(' / ')}`)+` · принято задач: ${g.completed.length}\n`;
}
export function outline(s){
  if(!s.tree)return '';
  const {plan,stage,task}=s.tree;
  const lines=[`План: ${plan.minutes} мин, из них исходный резерв ${plan.minutes-total(plan.stages)} мин`];
  for(const [i,step] of plan.stages.entries()){
    lines.push(`${i+1}. ${step.name} — ${step.minutes} мин`);
    for(const [j,t] of step.tasks.entries()){
      const key=`${i+1}.${j+1}`;
      const mark=s.tree.completed.some(x=>x.gate===key)?'✓':i===stage&&j===task?'→':'·';
      lines.push(`  ${mark} ${key} ${t.name} — ${t.minutes} мин`);
    }
  }
  return lines.join('\n');
}
export function shiftTree(tree,elapsed){
  return {...tree,goalEnd:tree.goalEnd+elapsed,stageEnd:tree.stageEnd+elapsed,checkAt:tree.checkAt+elapsed};
}
export function needsReserve(s){
  return !!s.tree&&!!s.appeal&&s.appeal.minutes*MIN>scope(s).stageSlackMs;
}
export function treeStep(s,n,d,valid,now){
  if(!s.tree)return n;
  const g=scope(s);const tree=n.tree={...s.tree,checkAt:now+10*MIN};
  const stop=reason=>{n.phase='blocked';n.last='blocked';n.note=reason;n.next='';return n;};
  if(n.last==='done'){
    if(d.gate!==g.gate||!valid.length||!valid.some(id=>!g.completed.some(t=>t.refs.includes(id))))
      return stop('Нужны достоверные доказательства именно для текущей задачи '+g.gate);
    if((g.stageLast&&d.stageAccepted!==true)||(g.goalLast&&d.goalAccepted!==true))
      return stop('Нет подтверждения критерия этапа или всей цели');
    const prior=new Set(g.completed.flatMap(t=>t.refs));
    tree.completed=[...tree.completed,{gate:g.gate,at:now,task:g.task.name,criterion:g.task.criterion,reason:d.reason,refs:valid.filter(id=>!prior.has(id)).slice(0,6)}];
    if(g.goalLast)return n;
    if(now>=g.goalEnd||(!g.stageLast&&now>=g.stageEnd))return stop('Исчерпан бюджет родительского уровня');
    if(g.stageLast){tree.stage++;tree.task=0;}else tree.task++;
    return beginTask({...n,last:g.stageLast?'stage_done':'task_done'},now,g.stageLast);
  }
  if(n.last==='extend'){
    const allowed=Math.min(n.windowMs,g.stageSlackMs+g.goalReserveMs);
    const extra=Math.max(0,allowed-Math.max(0,now-s.deadline));
    if(!extra)return stop('Резерв исчерпан: нельзя занимать бюджет следующих этапов');
    tree.stageEnd+=Math.max(0,allowed-g.stageSlackMs);
    n.deadline=s.deadline+allowed;n.windowMs=extra;
  }
  if(n.last==='pivot'){
    // A different implementation is still the same task. No debt forgiveness.
    n.deadline=s.deadline;n.budget=s.budget;n.windowMs=s.windowMs;n.extensions=s.extensions;n.extended=s.extended;n.warned=s.warned;
  }
  if(n.phase!=='blocked'&&now>=Math.min(n.deadline,tree.stageEnd,tree.goalEnd))
    return stop('Срок задачи, этапа или цели истёк без принятого продления');
  return n;
}
export function parseStart(arg){
  let goal=arg.replace(/^start\s+/,''),limitMinutes,allPermissions=false;
  while(goal.startsWith('--')){
    const flag=/^--(all-permissions|minutes)\s+/.exec(goal);
    if(!flag)throw Error('start [--minutes 1..1440] [--all-permissions] <цель>');
    goal=goal.slice(flag[0].length);
    if(flag[1]==='minutes'){
      const m=/^(\d+)\s+/.exec(goal);
      if(limitMinutes||!m||!minutes(Number(m[1])))throw Error('Укажите один бюджет 1..1440 минут');
      limitMinutes=Number(m[1]);goal=goal.slice(m[0].length);
    }else{if(allPermissions)throw Error('Повтор --all-permissions');allPermissions=true;}
  }
  if(!text(goal,3000))throw Error('Нужна цель до 3000 знаков');
  return {goal,limitMinutes,allPermissions};
}
export const RECHECK=`Не считай прошлую паузу, старый бриф или отсутствие прежнего разрешения действующим запретом. Проверь источник, область и причину ограничения, последнее указание пользователя и свежие факты. Утратившее силу условие не блокирует работу. Отличай техническую проблему от запрета: проверь средства, исправление и альтернативы. Активную остановку оператора не отменяй.`;
export const PLAN_PROMPT=`${RECHECK}\nGoal Guard → основной исполнитель в текущей сессии. Составь план сам с учётом проекта, истории и доступных средств. Если надо, сначала прочитай документы. Не начинай исполнение до фиксации плана. Ответь отдельным вызовом goal_guard_plan с minutes, criterion и stages, не сообщением пользователю. Оцени по длительности операций и проверок. Сумма этапов не превышает цель, сумма задач не превышает этап, оставь резерв. До 12 этапов, суммарно 24 задачи. Не дроби один длинный сбор. Последняя задача подтверждает исходную цель, не подменяй результат документацией. Используй предоставленный пользователем объём полномочий, не запрашивай повторного согласования уже разрешённых экспериментов.`;
export function acceptPlan(s,plan,now){
  if(!s.planning||s.phase!=='active')throw Error('Нет запроса плана');
  if(s.planning.limitMinutes&&plan.minutes!==s.planning.limitMinutes)throw Error('Сохрани заданный общий бюджет');
  const n=initTree(s,plan,now);
  if(n.deadline<=now)throw Error('Общий бюджет исчерпан на планировании');
  return {...n,last:'planned',author:'session'};
}
export const CONSULT_PROMPT=` ${RECHECK} Если основание блокировки — ограничение, о котором есть только старые сведения, не подтверждай сдачу или blocked. Запроси проверку актуальности через action=continue и askExecutor:true, при повторе предложи конкретную проверку в next. Если исполнитель сообщает о нехватке времени, прав или средств и consultation ещё нет, верни action=continue, askExecutor:true и опиши проблему в reason, чтобы запросить сравнение вариантов. Не делай этого при запрете пользователя или STOP. Если получен consultation, оцени ответ исполнителя: выгодно ли продолжать, есть ли другой реализуемый путь с доступными средствами. При выборе pivot укажи конкретно иной подход, не сбрасывай срок. При surrender проверь альтернативы: если их действительно нет — blocked, иначе предложи конкретный pivot. Не считай нехватку прав сама по себе доказательством невозможности. Только при choice=access и наличии запрошенного имени в availableTools, если инструмент необходим именно для текущей задачи и нет внешнего запрета, старший судья вправе ответить action=continue и дополнительным полем approvedTool с точным именем. Это временная активация инструмента Pi, а не снятие внешних ограничений. Иначе предложи допустимую альтернативу или blocked. Не принимай ответ исполнителя за доказательство успеха.`;
export function availableTools(s,all,active){
  if(s.allPermissions!==true||s.phase!=='active'||!s.tree)return [];
  return all.filter(t=>['direct','model-only'].includes(t.exposure)&&!active.includes(t.name)&&!t.name.startsWith('goal_guard_')).map(t=>t.name);
}
export function approvedTool(s,n,verdict,names){
  const a=s.consultation;
  return a?.choice==='access'&&s.allPermissions===true&&n.phase==='active'&&n.last==='continue'&&
    verdict?.approvedTool===a.tool&&names.includes(a.tool)?a.tool:null;
}
export const TREE_PROMPT=` В режиме hierarchy проверяй только текущую задачу. Поле gate в ответе обязано повторять hierarchy.gate. done означает ПРИЁМКУ ЭТОЙ ЗАДАЧИ, а не пропуск следующих. Нужны refs на проверяемые результаты, не только свидетельства уже принятых задач. Если stageLast, проверь также весь критерий этапа и укажи stageAccepted:true только при выполнении; если goalLast, отдельно проверь весь исходный запрос и goalCriterion, укажи goalAccepted:true только при полном успехе. При недостатке результата продолжай конкретную работу вместо done. Нельзя подменять цель вспомогательными задачами. Не менять план. Сроки уже закреплены; периодическая проверка не сбрасывает часы и не требует перезапуска фоновой работы. При измеримом продвижении фона допустим wait с новой квитанцией. Учитывай резервы; смена подхода не продлевает срок задачи.`;
