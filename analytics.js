const GC = (() => {
const isPending = row => ["base_price_missing","base_price_mismatch","gap"].includes(row.status);
const pctClass = value => value == null ? "pending" : Number(value) > 0 ? "up" : Number(value) < 0 ? "down" : "flat";
const pctText = value => value == null ? "—" : `${Number(value) > 0 ? "+" : ""}${Number(value).toFixed(2)}%`;
const escapeHtml = value => String(value).replace(/[&<>'"]/g, char => ({"&":"&amp;","<":"&lt;",">":"&gt;","'":"&#39;",'"':"&quot;"}[char]));
const sources = {eastmoney:"东方财富",tencent:"腾讯财经",sina:"新浪财经"};
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const positive = v => Number.isFinite(v) && v > 0;
const cash = v => positive(v) ? "¥" + v.toFixed(2) : "—";
const keyOf = r => r.signal_date + "/" + r.symbol;
const validStock = r => /^\d{6}\.(SZ|SH|BJ)$/.test(r.symbol) && datePattern.test(r.signal_date);
function verified(data,market) {
  if(data.version!==1 || !Array.isArray(data.days) || !data.days.length ||
     data.days.at(-1)!==data.as_of || data.as_of < market.as_of ||
     !data.days.every((d,i)=>datePattern.test(d) && (!i || d>data.days[i-1])) ||
     typeof data.updated_at!=="string" || !data.series || typeof data.series!=="object") return false;
  if(data.as_of===market.as_of && data.updated_at<market.updated_at) return false;
  return Object.values(data.series).every(v=>v && Object.hasOwn(sources,v.source) &&
    v.bars && Object.entries(v.bars).every(([d,b])=>datePattern.test(d) && Array.isArray(b) &&
    positive(b[0]) && positive(b[1]) && (b[2]===null || Number.isFinite(b[2]))));
}
async function getJSON(path) {
  const res=await fetch(path+"?v="+Math.floor(Date.now()/1000),{cache:"no-store",signal:AbortSignal.timeout(10000)});
  if(!res.ok) throw Error("读取失败");
  return res.json();
}
async function loadData(market,signals) {
  if (location.protocol === "file:") return {market,signals,notes:["离线数据"]};
  const [quotes,listing]=await Promise.allSettled([getJSON("./market-data.json"),getJSON("./public-signals.json")]);
  const notes=[];
  if (quotes.status==="fulfilled" && quotes.value && verified(quotes.value,market)) market=quotes.value;
  else notes.push("行情同步失败，显示已保存数据");
  if (listing.status==="fulfilled" && listing.value?.schema_version===1 &&
      Array.isArray(listing.value.signals) && listing.value.signals.length &&
      listing.value.signals.every(row=>row && validStock(row))) signals=listing.value.signals;
  else notes.push("名单暂未同步");
  return {market,signals,notes};
}
function sessionsFor(date,market) {
  return market.days.filter(d => d > date).slice(0,20);
}
function pricePoint(row,date,market) {
  const point = market.series[keyOf(row)]?.bars?.[date];
  if (!point || !positive(point[0]) || !positive(point[1])) return null;
  return {date, close:point[0], hfq_close:point[1], change:Number.isFinite(point[2]) ? point[2] : null};
}
function track(row,market) {
  if (!validStock(row)) return {...row,status:"base_price_missing",observations:[]};
  const base = pricePoint(row,row.signal_date,market);
  const days = sessionsFor(row.signal_date,market);
  if (!base) return {...row,status:"base_price_missing",observations:[]};
  if (Math.abs(base.close - Number(row.screenshot_close)) >= 0.005 || !positive(+row.screenshot_close)) {
    return {...row,status:"base_price_mismatch",observations:[],base};
  }
  const observations = days.map((date,i) => {
    const p = pricePoint(row,date,market);
    return {session:i+1,date,...p,return_pct:p ? (p.hfq_close/base.hfq_close-1)*100 : null};
  });
  const missing = observations.some(p=>p.return_pct == null);
  return {...row,base,observations, status:missing ? "gap" : days.length === 20 ? "completed" : "tracking"};
}
const lastPoint = row => row.observations?.at(-1) ?? row.base;
const periods = [5, 10, 20, 30, 60];

function brokenPairs(values) {
  const broken = [];
  for (let index=1; index<periods.length; index++) {
    const short = values?.[index-1], long = values?.[index];
    if (positive(short) && positive(long) && short <= long) {
      broken.push(`MA${periods[index-1]} ≤ MA${periods[index]}`);
    }
  }
  return broken;
}

const fullMA = values => Array.isArray(values) && values.length === periods.length && values.every(positive);

function entryCheck(entry, date, previousDate) {
  const current = entry?.ma?.[date];
  const prior = entry?.prior;
  const issues = [];
  const today = brokenPairs(current);
  if (today.length) issues.push("入选日 " + today.join("、"));
  const linked = previousDate && prior?.date === previousDate;
  if (linked && fullMA(current) && fullMA(prior.current) &&
      today.join() !== brokenPairs(prior.current).join()) {
    return {state:"unknown",label:"待核",reason:"两组行情的入选日排列不一致"};
  }
  if (linked) {
    const yesterday = brokenPairs(prior.ma);
    if (yesterday.length) issues.push("前一日 " + yesterday.join("、"));
    if (prior.widened === false) issues.push("MA5 与 MA10 间距未扩大");
  }
  const complete = linked && fullMA(current) && fullMA(prior.current) && fullMA(prior.ma) && typeof prior.widened === "boolean";
  if (issues.length) return {state:"different",label:"有差异",reason:issues.join("；")};
  if (!complete) return {state:"unknown",label:"待核",reason:"缺少连续两日的完整均线"};
  return {state:"match",label:"一致",reason:"连续两日五线严格多头，MA5 与 MA10 间距扩大"};
}

function position(point, values) {
  const ma20 = values?.[2];
  if (!positive(point?.close) || !positive(ma20)) return {state:"unknown",label:"待核",bias:null};
  const bias = (point.close / ma20 - 1) * 100;
  const [state,label] = point.close < ma20 ? ["below","低于均线"] :
    bias <= 8 + 1e-10 ? ["near","距均线较近"] :
    bias <= 15 + 1e-10 ? ["wide","偏离较大"] : ["high","追高风险高"];
  return {state,label,bias,ma20};
}

function evaluateExit(row, averages, mode="both") {
  if (!row.base || row.status === "base_price_mismatch") return {state:"review", label:"基准待核"};
  const checks = row.observations.filter(point=>point.session>=2);
  if (!checks.length) return {state:"waiting", label:"等待 D2"};
  let gap = false;
  for (const point of checks) {
    const values = averages?.[point.date];
    if (!positive(point.close) || !Array.isArray(values)) {
      gap = true;
      continue;
    }
    const reasons = [];
    if (mode !== "channel" && positive(values[2]) && point.close < values[2]) reasons.push("收盘低于 MA20");
    const broken = brokenPairs(values);
    if (mode !== "ma20" && broken.length) reasons.push(`通道关闭（${broken[0]}）`);
    if (reasons.length) return {state:"hit", label:"已触发", point, reasons, gap};
    if (mode === "ma20" ? !positive(values[2]) : !fullMA(values)) gap = true;
  }
  return gap ? {state:"review", label:"数据待核"} : {state:"clear", label:"未触发"};
}

function extremes(row, points) {
  if (!points.length || points.some(point=>!Number.isFinite(point.return_pct))) return null;
  let peak = {...row.base,return_pct:0,session:0};
  let drawdown = 0, start = null, end = null;
  for (const point of points) {
    if (point.hfq_close > peak.hfq_close) peak = point;
    const fall = (point.hfq_close / peak.hfq_close - 1) * 100;
    if (fall < drawdown) {
      drawdown = fall;
      start = peak;
      end = point;
    }
  }
  return {peak,drawdown,start,end};
}

function analyze(signal, market) {
  const row = track(signal, market);
  const valid = row.base && row.status !== "base_price_mismatch";
  const entry = valid ? market.series[keyOf(row)] : null;
  const prior = market.days[market.days.indexOf(row.signal_date)-1];
  row.check = entryCheck(entry, row.signal_date, prior);
  row.initial = position(row.base, entry?.ma?.[row.signal_date]);
  const point = lastPoint(row);
  row.latest = position(point, entry?.ma?.[point?.date]);
  row.exit = evaluateExit(row, entry?.ma);
  row.trigger = row.exit.gap ? null : row.exit.point;
  row.stats = extremes(row, row.observations);
  return row;
}

const strategies = [
  {key:"hold",name:"持有至期末"},
  {key:"channel",name:"通道关闭"},
  {key:"ma20",name:"收盘低于 MA20"},
  {key:"both",name:"双条件先到"}
];

function replay(row, market, horizon) {
  const points = row.observations.slice(0,horizon || 20);
  if (!points.length || (horizon && points.length < horizon) || !extremes(row,points)) return null;
  const averages = market.series[keyOf(row)]?.ma;
  if (!points.every(point=>fullMA(averages?.[point.date]))) return null;
  const last = points.at(-1);
  const results = {};
  for (const {key} of strategies) {
    const signal = key === "hold" ? null : evaluateExit({...row,observations:points},averages,key).point;
    const stop = signal || last;
    const path = points.slice(0,stop.session);
    const after = points.slice(stop.session);
    results[key] = {
      signal, stop, value:stop.return_pct, delta:stop.return_pct-last.return_pct,
      drawdown:extremes(row,path).drawdown,
      rebound:after.length ? after.some(point=>point.hfq_close>stop.hfq_close) : null
    };
  }
  return {row,results,last};
}

const mean = values => values.length ? values.reduce((total,value)=>total+value,0)/values.length : null;
function summarize(records,key) {
  const outcomes = records.map(record=>record.results[key]);
  const values = outcomes.map(item=>item.value).sort((left,right)=>left-right);
  const count = values.length, mid = Math.floor(count/2);
  const wins = values.filter(value=>value>0), losses = values.filter(value=>value<0);
  const after = outcomes.filter(item=>item.rebound !== null);
  const triggered = outcomes.filter(item=>item.signal);
  return {
    mean:mean(values),median:!count ? null : count%2 ? values[mid] : (values[mid-1]+values[mid])/2,
    winRate:count ? wins.length/count*100 : null,
    ratio:wins.length && losses.length ? mean(wins)/-mean(losses) : null,
    worst:count ? Math.min(...outcomes.map(item=>item.drawdown)) : null,
    days:mean(outcomes.map(item=>item.stop.session)),delta:mean(outcomes.map(item=>item.delta)),
    hits:triggered.length, after:after.length, rebounds:after.filter(item=>item.rebound).length,
    saved:after.filter(item=>item.delta>0).length, missed:after.filter(item=>item.delta<0).length
  };
}
return {loadData,analyze,strategies,replay,summarize,position,extremes,evaluateExit,entryCheck,
  periods,validStock,positive,sources,keyOf,datePattern,cash,lastPoint,escapeHtml,pctClass,pctText,isPending};
})();
