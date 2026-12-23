'use strict';
const {runLoop}=require('./connector-loop.cjs');
// When the Center asks for traffic labels. The vendored ledger keeps its own
// limits: one paid request per platform in each four-hour window and five US
// dollars a month. A plan only ever asks less often and spends less.
const WINDOW=4*3600_000,DAY=86400_000,BEIJING=8*3600_000,LEDGER_LIMIT=5_000_000,PRICE_RETRY_MS=15*60_000;
const EVERY_WINDOW=Object.freeze(['00:00','04:00','08:00','12:00','16:00','20:00']);
const HELD='月预算不足，保留云端缓存';

// collectAt lists times of day in Beijing time (UTC+8), the clock the ledger
// already uses for its months. Without it the Center keeps the original
// rhythm, one collection at the start of every window. Each time needs a
// window of its own, since the ledger takes one request per platform in each.
function labelsPlan(config={}){
 const times=config.collectAt===undefined?EVERY_WINDOW:config.collectAt;
 if(!Array.isArray(times)||!times.length||times.length>6)throw Error('Labels collectAt must list one to six times of day');
 const minutes=times.map(time=>{
  const match=typeof time==='string'&&/^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if(!match)throw Error('Labels collectAt times must look like 09:00');
  return Number(match[1])*60+Number(match[2]);
 }).sort((a,b)=>a-b);
 const offsets=minutes.map(minute=>(minute*60_000-BEIJING+DAY)%DAY).sort((a,b)=>a-b);
 if(new Set(offsets.map(offset=>Math.floor(offset/WINDOW))).size!==offsets.length)throw Error('Each labels collectAt time needs a four-hour window of its own');
 const limitMicros=config.monthLimitMicros===undefined?LEDGER_LIMIT:config.monthLimitMicros;
 if(!Number.isSafeInteger(limitMicros)||limitMicros<1||limitMicros>LEDGER_LIMIT)throw Error('Labels monthLimitMicros must be a whole number from 1 to 5000000');
 const clock=minute=>String(Math.floor(minute/60)).padStart(2,'0')+':'+String(minute%60).padStart(2,'0');
 return {times:minutes.map(clock),offsets,limitMicros};
}

// The first planned time after a moment.
function slotAfter(moment,{offsets}){
 const midnight=Math.floor(moment/DAY)*DAY;
 for(let day=midnight;;day+=DAY)for(const offset of offsets)if(day+offset>moment)return day+offset;
}
// A request covers the planned time in its own four-hour window, whether it
// came before or after that time, so the platform is next due at the first
// planned time at or after the end of that window. That is always a planned
// time, never inside the used window, and for the default plan exactly the
// ledger's own next_due.
const dueAfter=(attempt,plan)=>slotAfter((Math.floor(attempt/WINDOW)+1)*WINDOW-1,plan);

// The ledger moves next_due to the end of the window when it reserves; the plan
// moves it on, so the board's "next update" and the ledger's own check agree. A
// platform held back by the monthly limit waits for the current plan's next
// planned time; while the plan is unchanged none lies between now and the
// time it was given, so that time stays. A failed price check waits for its retry.
function align(db,platformId,plan,now,retry){
 const row=db.prepare('SELECT * FROM label_platforms WHERE id=?').get(platformId);
 if(!row)return row;
 let due=row.next_due;
 if(row.status==='budget_exhausted'){if(due!=null)due=slotAfter(Math.min(due-1,now),plan);}
 else if(row.last_attempt!=null)due=dueAfter(row.last_attempt,plan);
 const retryAt=retry.get(platformId);
 if(retryAt!=null&&(due==null||due<retryAt))due=retryAt;
 if(row.next_due!==due){db.prepare('UPDATE label_platforms SET next_due=? WHERE id=?').run(due,platformId);row.next_due=due;}
 return row;
}

// One pass of the worker. Every platform is lined up with the plan first. A due
// one then meets the cheapest checks first: the Center's monthly limit, here
// and without any network request; the provider's free price check; and only
// then the paid request, inside the ledger's own reservation.
async function collectDue({db,store,collector,endpoints,plan,now=Date.now,retry=new Map(),signal}){
 store.recoverLabelRequests(db,now());
 store.noteLabelWorker(db,{configured:true,now:now(),message:`每天 ${plan.times.join('、')}（北京时间）采集`});
 const results=[];
 for(const endpoint of endpoints){
  if(signal?.aborted)break;
  const row=align(db,endpoint.platformId,plan,now(),retry);
  if(row.next_due!=null&&row.next_due>now())continue;
  const budget=store.labelBudget(db,now());
  if(plan.limitMicros-budget.spentMicros-budget.reservedMicros<endpoint.maxCostMicros){
   // Held without any network request until the next planned time, not until
   // the month turns at midnight or the limit is raised. Reported once.
   db.prepare("UPDATE label_platforms SET status='budget_exhausted',message=?,next_due=? WHERE id=?").run(HELD,slotAfter(now(),plan),endpoint.platformId);
   if(row.status!=='budget_exhausted')results.push({platformId:endpoint.platformId,status:'budget_exhausted'});
   continue;
  }
  const result=await collector.collect(endpoint.id);
  // A failed price check reserves nothing; ask again a little later, not every minute.
  if(result.status==='price_unavailable')retry.set(endpoint.platformId,now()+PRICE_RETRY_MS);else retry.delete(endpoint.platformId);
  align(db,endpoint.platformId,plan,now(),retry);
  results.push({platformId:endpoint.platformId,status:result.status});
 }
 return results;
}

const count=(results,status)=>results.filter(result=>result.status===status).length;
const summary=results=>`Labels collection: ${results.length} platform${results.length===1?'':'s'} due, ${count(results,'success')} updated, ${count(results,'uncertain')} unconfirmed, ${count(results,'price_unavailable')} failed the price check, ${count(results,'budget_exhausted')} held by the monthly limit`;

// The worker's loop, on the loop every scheduled connector shares (connector-loop.cjs): a pass a minute until
// it is stopped, or until its configuration no longer points at this ledger or no longer enables collection.
// A plan it cannot follow ends it with an error before anyone is asked. A pass that throws is retried after a
// minute and then longer, and noted in the ledger, where the board and the connector list read it. Failed
// price checks are remembered for as long as the loop runs.
async function runPasses({db,store,collector,endpoints,config,readConfig,signal,now=Date.now,tickMs=60000,log=console.log,...loop}){
 const retry=new Map();let plan;
 await runLoop({...loop,cycleMs:tickMs,signal,
  unchanged:async()=>{
   const current=await readConfig();
   if(current.orgId!==config.orgId||current.database!==config.database||current.collectionEnabled!==true)return false;
   plan=labelsPlan(current);return true;
  },
  cycle:async()=>{const results=await collectDue({db,store,collector,endpoints,plan,now,retry,signal});if(results.length)log(summary(results));},
  report:async({ok,reason})=>{if(!ok)store.noteLabelWorker(db,{configured:true,now:now(),message:`采集出错（${reason}），稍后重试`});}});
}

// The board shows the Center's monthly limit when it is below the ledger's.
function planBudget(budget,plan){
 if(budget.limitMicros===plan.limitMicros)return budget;
 const remainingMicros=Math.max(0,plan.limitMicros-budget.spentMicros-budget.reservedMicros);
 return {...budget,limitMicros:plan.limitMicros,remainingMicros,blocked:remainingMicros===0};
}

module.exports={labelsPlan,slotAfter,dueAfter,collectDue,runPasses,planBudget};
