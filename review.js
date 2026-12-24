async function showReview() {
const {market,signals,notes} = await GC.loadData(window.GC_CLOSES,window.GOLDEN_CHANNEL_DATA.signals);
const records = signals.map(signal => GC.analyze(signal,market));
const eligible = records.filter(row => !GC.isPending(row) && row.observations.length && row.observations.every(point => {
  const values = market.series[GC.keyOf(row)]?.ma?.[point.date];
  return values?.length === 5 && values.every(GC.positive);
}));
const waiting = records.filter(row => !row.observations.length && row.exit.state === "waiting").length;
const entries = ["入选日收盘（观察基准）","回调至 MA5","回调至 MA10","回调至 MA20","乖离率 0%～3%","乖离率 3%～5%","乖离率 5%～8%","乖离率 8%～10%","乖离率 10%～15%","乖离率 15% 以上"];
const parameters = [0,3,5,8,10,15,Infinity];
const rules = ["不主动止盈","固定止盈","移动止盈","均线止盈"];
const settings = [[0],[10,15,20],[3,5,8],[5,10]];
const choices = [0,10,5,5];
const screen = document.getElementById("screen");
const mean = values => values.length ? values.reduce((sum,value)=>sum+value,0)/values.length : null;
const number = value => value == null ? "—" : (value>0?"+":"")+value.toFixed(2);
const pct = value => value == null ? "—" : `<span class="${GC.pctClass(value)}">${number(value)}%</span>`;
const priceReturn = (point,base) => (point.hfq_close/base.hfq_close-1)*100;
const indexOfStop = row => row.trigger?.session ?? Infinity;
const label = row => GC.escapeHtml(row.name)+"<small>"+row.signal_date+"</small>";
const option = (text,index,selected) => `<option value="${index}" ${index===selected?"selected":""}>${text}</option>`;
let view = "profit";
let mode = 0;
let selected = 1;
let focusKey = "";

function paths(row) {
  const averages = market.series[GC.keyOf(row)]?.ma || {};
  return [{...row.base,session:0,return_pct:0},...row.observations].map(point=>({
    ...point,ma:averages[point.date]
  }));
}

function findEntry(points,stop,entryMode) {
  if (!entryMode) return points[0];
  return points.find((point,index)=>{
    if (!index || index>=stop || point.hfq_close>=points[index-1].hfq_close) return false;
    if (entryMode<=3) return Math.abs(point.close/point.ma[entryMode-1]-1)<=0.01+1e-10;
    const bias = (point.close/point.ma[2]-1)*100;
    return bias>=parameters[entryMode-4] && bias<parameters[entryMode-3];
  });
}

function trial(row,entryMode) {
  const points = paths(row);
  const stop = indexOfStop(row);
  const entry = findEntry(points,stop,entryMode);
  if (!entry) return {row,points,stop};
  const end = points[Math.min(stop,points.length-1)];
  const track = points.slice(entry.session,end.session+1).map(point=>({...point,gain:priceReturn(point,entry)}));
  const last = track.at(-1);
  const results = [{point:last,active:false}];
  for (let rule=1;rule<rules.length;rule++) {
    let peak = entry.hfq_close;
    const hit = track.find((point,index)=>{
      peak = Math.max(peak,point.hfq_close);
      if (!index || point.session>=stop || point.gain<=0) return false;
      if (rule===1) return point.gain+1e-10>=choices[1];
      if (rule===2) return 100*(1-point.hfq_close/peak)+1e-10>=choices[2];
      const line = choices[3]===5?0:1;
      const prior = track[index-1];
      return prior.close>=prior.ma[line] && point.close<point.ma[line];
    });
    results.push({point:hit||last,active:!!hit});
  }
  return {row,points,stop,entry,track,results,last};
}

function table(headers,rows,highlight=-1) {
  const head = headers.map(title=>`<th>${title}</th>`).join("");
  const body = rows.map((cells,index)=>`<tr class="${index===highlight?"chosen":""}">${cells.map(value=>`<td>${value}</td>`).join("")}</tr>`).join("");
  return `<div class="scroll"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function hero(title,note,stats,withMode=false) {
  const select = withMode ? `<label>观察起点<select id="mode">${entries.map((text,index)=>option(text,index,mode)).join("")}</select></label>` : "";
  return `<div class="hero"><div class="row"><h1>${title}</h1>${select}</div><p>${note}</p><div class="stats">${stats.map(([key,value])=>`<div><span>${key}</span><strong>${value}</strong></div>`).join("")}</div></div>`;
}

const stopText = "入选即视为通道开启。D1 不检查止损。从 D2 收盘开始，收盘低于 MA20，或 MA5 ＞ MA10 ＞ MA20 ＞ MA30 ＞ MA60 不再成立，首次满足任一项即触发。仅间距缩小不触发。";
const entryText = "回调暂按当日复权收盘低于前一日，且收盘价首次符合所选条件记录。均线附近暂取上下 1%，MA20 乖离率分组含下限、不含上限。止损当天及以后不再寻找买点。";
const pendingText = `共 ${records.length} 条入选记录，${waiting} 条等待 D1，${records.length-eligible.length-waiting} 条数据待核。`;

function qualityPage(compact=false) {
  const groups = [5,10].map(level=>{
    const reached = eligible.filter(row=>row.observations.some(point=>point.session<indexOfStop(row) && point.return_pct>level+1e-10));
    const closed = eligible.filter(row=>!reached.includes(row) && (row.trigger || row.status==="completed")).length;
    return [level,reached,closed];
  });
  const targets = table(["目标","已达标","已结束未达标","仍观察","等待 D1","达标个股"],groups.map(([level,reached,closed])=>[
    "超过 "+level+"%",reached.length,closed,eligible.length-reached.length-closed,waiting,reached.map(row=>GC.escapeHtml(row.name)).join("、")||"—"
  ]));
  const individual = table(["股票 / 入选日","入选日 MA20 乖离率","止损前最高收盘涨幅","首次超过 5%","首次超过 10%","止损信号"],eligible.map(row=>{
    const before=row.observations.filter(point=>point.session<indexOfStop(row));
    const when=level=>before.find(point=>point.return_pct>level+1e-10)?.date||"—";
    return [label(row),pct(row.initial.bias),before.length?pct(Math.max(0,...before.map(point=>point.return_pct))):"—",when(5),when(10),row.trigger?.date||row.exit.label];
  }))+'<p class="note">最高收盘涨幅包含入选日的 0%。D1 记录涨跌，止损从 D2 收盘开始检查。</p>';
  if (compact) {
    return `<article id="quality"><div class="row"><h2>选股质量</h2><small>首次止损前 · 两档可重叠</small></div>
      ${targets}
      <details id="qualityDetails"><summary>逐只查看达标日期和止损信号（${eligible.length} 条）</summary>${individual}</details>
    </article>`;
  }
  return hero("止损前，股价曾涨到哪里？","以入选日收盘为基准，只统计首次止损之前的收盘涨幅。两档分别统计，可以重叠。",[
    ["入选记录",records.length],["已有后续行情",eligible.length],["曾超过 5%",groups[0][1].length],["曾超过 10%",groups[1][1].length]
  ])+`<article><h2>选股达标情况</h2>${targets}
  <p class="note">${pendingText} 未满观察期且尚无结论的记录单列。达标只描述价格走势，不代表实现盈利。</p></article>
  <article><h2>逐条核对</h2>${individual}</article>`;
}

function entryPage() {
  const candidates = entries.slice(1).map((name,index)=>{
    const samples = eligible.map(row=>trial(row,index+1));
    const found = samples.filter(sample=>sample.entry);
    const ready = found.filter(sample=>sample.track.length>1);
    const dropped = samples.filter(sample=>!sample.entry && sample.row.trigger).length;
    const count = level=>ready.filter(sample=>sample.track.some(point=>point.session<sample.stop && point.gain>level+1e-10)).length;
    return [name,found.length,dropped,samples.length-found.length-dropped,ready.length,count(5),count(10),`<button data-entry="${index+1}">对比止盈</button>`];
  });
  const headers=["回调条件","出现买点","先止损","未等到且未止损","买点后有行情","曾超 5%","曾超 10%","查看"];
  return hero("等回调，能等到多少次机会？",pendingText,[
    ["已有后续行情",eligible.length],["D2 触发止损",eligible.filter(row=>row.trigger?.session===2).length],["等待 D1",waiting],["回调条件",candidates.length]
  ])+`<article><h2>按均线位置观察</h2><p class="note">${entryText}</p>${table(headers,candidates.slice(0,3))}</article>
  <article><h2>按回调日 MA20 乖离率观察</h2><p class="note">每种条件独立寻找首次机会，同一只股票可以出现在多行。涨幅从各自买点的收盘价算起，截止于止损前。</p>${table(headers,candidates.slice(3))}</article>`;
}

function stopPage() {
  const hits = eligible.filter(row=>row.trigger);
  const after = hits.filter(row=>row.observations.length>row.trigger.session);
  const values = after.map(row=>priceReturn(row.observations.at(-1),row.trigger));
  return hero("止损信号出现后，股价怎么走？",stopText,[
    ["有行情的记录",eligible.length],["触发止损",hits.length],["触发后仍有行情",after.length],["触发后暂无行情",hits.length-after.length]
  ])+`<article><h2>触发日与后续收盘对比</h2><p class="note">在有后续行情的 ${after.length} 条记录里，最新收盘低于触发日的有 ${values.filter(value=>value<0).length} 条，高于触发日的有 ${values.filter(value=>value>0).length} 条，持平 ${values.filter(value=>value===0).length} 条。各批次观察长度不同。</p>
  ${table(["股票 / 入选日","首次触发","触发原因","自入选涨跌","触发后至最新"],hits.map(row=>[label(row),row.trigger.date,GC.escapeHtml(row.exit.reasons.join("、")),pct(row.trigger.return_pct),after.includes(row)?pct(priceReturn(row.observations.at(-1),row.trigger)):"—"]))}
  <p class="note">此处核对全部信号。等待回调时若先止损，计为放弃买入，不计交易亏损。</p></article>`;
}
function plot(sample) {
  const points=sample.track;
  const gains=points.map(point=>point.gain);
  const top=Math.max(1,...gains), bottom=Math.min(-1,...gains);
  const x=point=>56+(point.session-sample.entry.session)/(points.length-1)*492;
  const y=value=>22+(top-value)/(top-bottom)*148;
  const hit=sample.results[selected];
  return `<svg class="chart" viewBox="0 0 580 210" role="img" aria-label="从观察起点到基准结束的累计涨跌幅，金色圆点标记主动止盈">
    ${[top,0,bottom].map(value=>`<path d="M56 ${y(value)} H548" stroke="#cedae7" stroke-dasharray="${value?"4 4":"none"}"/><text x="48" y="${y(value)+4}" text-anchor="end" fill="#506880" font-size="13">${value.toFixed(1)}%</text>`).join("")}
    <polyline fill="none" stroke="#2b6094" stroke-width="3" points="${points.map(point=>x(point)+","+y(point.gain)).join(" ")}"/>
    ${points.map(point=>`<circle cx="${x(point)}" cy="${y(point.gain)}" r="3.5" fill="#2b6094"><title>${point.date}　${number(point.gain)}%</title></circle>`).join("")}
    ${hit.active?`<circle cx="${x(hit.point)}" cy="${y(hit.point.gain)}" r="7" fill="#f8bd4c" stroke="#80520f" stroke-width="2"/>`:""}
    <text x="56" y="201" fill="#506880" font-size="14">${sample.entry.date}</text>
    <text x="548" y="201" text-anchor="end" fill="#506880" font-size="14">${sample.last.date}</text>
  </svg>`;
}

function parametersFor(rule) {
  if (!rule) return "只执行原止损";
  return `<select data-rule="${rule}" aria-label="${rules[rule]}参数">${settings[rule].map(value=>option(rule===3?"下穿 MA"+value:(rule===1?"涨幅达 ":"回撤达 ")+value+"%",value,choices[rule])).join("")}</select>`;
}

function delta(sample,rule) {
  return sample.results[rule].point.gain-sample.last.gain;
}

function caseStudy(samples) {
  const ranked = [...samples].sort((left,right)=>Number(right.results[selected].active)-Number(left.results[selected].active)||Math.abs(delta(right,selected))-Math.abs(delta(left,selected)));
  const sample = ranked.find(item=>GC.keyOf(item.row)===focusKey)||ranked[0];
  const result=sample.results[selected];
  const baseline = sample.row.trigger?"触发原止损":sample.row.status==="completed"?"观察期末":"快照日，未止损";
  const diff=delta(sample,selected);
  return `<div class="grid"><article><div class="row"><h2>个股走势</h2><select id="case" aria-label="选择个股">${ranked.map(item=>option(GC.escapeHtml(item.row.name)+" · "+item.row.signal_date.slice(5)+(item.results[selected].active?"　止盈":""),GC.keyOf(item.row),GC.keyOf(sample.row))).join("")}</select></div>
  <p class="note">蓝线为基准累计涨跌幅，金点为所选规则的首次止盈信号。</p>${plot(sample)}</article>
  <article><div class="row"><h2>逐笔对照</h2><small>${GC.escapeHtml(sample.row.name)}</small></div>
  <div class="detail">不主动止盈<b>${pct(sample.last.gain)}</b><p>${sample.last.date} · ${baseline}</p></div>
  <div class="detail">${rules[selected]}<b>${pct(result.point.gain)}</b><p>${result.point.date} · ${result.active?"主动止盈":"沿用基准"}</p></div>
  <p class="note">相差 ${number(diff)} 个百分点。${sample.row.trigger?"基准已触发止损。":"基准尚未触发止损，比较结果可能变化。"}</p></article></div>`;
}

function profitPage() {
  const all = eligible.map(row=>trial(row,mode));
  const samples = all.filter(sample=>sample.track?.length>1);
  const late = all.filter(sample=>sample.track?.length===1).length;
  const closed=samples.filter(sample=>sample.row.trigger).length;
  const heading = hero("主动止盈，能改善结果吗？",mode?"按同一个回调起点比较四种退出方式。等待时已止损的记录不计入。":"先从入选日观察信号表现。切换到回调条件，可单独查看等到买点后的结果。",[
    ["已有后续行情",eligible.length],["起点后可比较",samples.length],["基准已止损",closed],["基准未止损",samples.length-closed]
  ],true);
  const rulesNote=`<details><summary>查看试算规则与限制</summary><p>${stopText} 同日满足止盈和止损时，原止损优先。</p><p>${entryText}</p>
  <p>固定止盈看收盘涨幅达到设定值。移动止盈看从起点以来最高复权收盘回撤达到设定值。均线止盈看从线上或相等变为收盘低于均线。后两项均要求相对起点仍有盈利，参数仅供试算。</p>
  <p>所有方案均使用同一组记录，按后复权收盘价计算。以首次信号日的收盘涨跌幅作对照，未触发时取最新观察值。差值按全部可比较记录等权平均，未改变的记录差值为零。信号日就是最后一个观察日时，差值暂为零。</p>
  <p>${pendingText} 当前条件下，${all.filter(sample=>!sample.entry&&sample.row.trigger).length} 条先止损，${all.filter(sample=>!sample.entry&&!sample.row.trigger).length} 条未出现买点且未止损，${late} 条起点后尚无行情。</p></details>`;
  if (!samples.length) return heading+`<article><h2>暂无可配对记录</h2><p class="note">出现买点的 ${late} 条记录还没有后续收盘数据。请切换观察起点查看其他条件。</p>${rulesNote}</article>`;
  const tabs=rules.slice(1).map((name,index)=>`<button aria-pressed="${index+1===selected}" data-focus="${index+1}">${name}</button>`).join("");
  const rows=rules.map((name,rule)=>{
    const differences=samples.map(sample=>delta(sample,rule));
    const count=samples.filter(sample=>sample.results[rule].active).length;
    return [name,parametersFor(rule),rule?count:"—",pct(mean(samples.map(sample=>sample.results[rule].point.gain))),rule?number(mean(differences)):"基准",rule?differences.filter(value=>value>0).length+" / "+differences.filter(value=>value<0).length:"—"];
  });
  const changed=samples.filter(sample=>sample.results[selected].active);
  const later=changed.filter(sample=>sample.last.session>sample.results[selected].point.session);
  const unfinished=changed.filter(sample=>!sample.row.trigger && sample.row.status!=="completed");
  const status=unfinished.length
    ? `其中 ${unfinished.length} 条的基准仍在跟踪，差值会随行情变化。`
    : "未触发原止损的基准按最近一次收盘暂计。";
  return heading+`<article><div class="row"><h2>同一批记录，四种退出方式</h2><div class="tabs">${tabs}</div></div>
    ${table(["退出方式","试算条件","主动止盈数","平均涨跌","较基准（百分点）","高于 / 低于基准"],rows,selected)}
    <p class="note">各组均保留原止损规则。${rules[selected]}触发 ${changed.length} 条，${later.length} 条有后续行情可对比。${status} 差值由未四舍五入的数据计算。</p>${rulesNote}</article>
    ${caseStudy(samples)}
    <article><h2>全部配对记录</h2>${table(["股票 / 入选日","观察起点","基准截止","基准涨跌",rules[selected]+"信号","方案涨跌","差值（百分点）"],samples.map(sample=>{
      const result=sample.results[selected];
      return [label(sample.row),sample.entry.date,sample.last.date+(sample.row.trigger?" · 止损":" · 暂计"),pct(sample.last.gain),result.active?result.point.date:"沿用基准",pct(result.point.gain),number(delta(sample,selected))];
    }))}</article>`;
}

const pageOptions = new URLSearchParams(location.search);
const simple = pageOptions.get("full")!=="1";
const initialMode = Number(pageOptions.get("start"));
if (Number.isInteger(initialMode) && entries[initialMode]) mode=initialMode;
document.body.classList.toggle("simple",simple);

function summaryPage() {
  const groups = entries.map((name,index)=>eligible.map(row=>trial(row,index)).filter(sample=>sample.track?.length>1));
  const reached = (samples,level)=>samples.filter(sample=>sample.track.some(point=>point.session<sample.stop && point.gain>level+1e-10)).length;
  const triggered = eligible.filter(row=>row.trigger).length;
  const overview = hero("选股表现",`入选 ${records.length} 条，${waiting} 条等待首日行情。涨幅从入选日收盘算起，只看首次止损前。止损从 D2 收盘开始检查。`,[
    ["已有后续行情",eligible.length],["曾涨超 5%",reached(groups[0],5)],["曾涨超 10%",reached(groups[0],10)],["已触发止损",triggered]
  ]);
  const names = ["入选日","MA5","MA10","MA20",...entries.slice(4).map(text=>text.replace("乖离率 ",""))];
  const entryRows = groups.map((samples,index)=>[
    `<button data-start="${index}" aria-pressed="${index===mode}" aria-label="查看从${entries[index]}起算的止盈对比">${names[index]}</button>`,
    samples.length,samples.length?reached(samples,5):"—",samples.length?reached(samples,10):"—"
  ]);
  const samples = groups[mode];
  const exitNames = ["不主动止盈",`涨到 ${choices[1]}% 止盈`,`高点回撤 ${choices[2]}%`,`跌破 MA${choices[3]} 止盈`];
  const exits = exitNames.map((name,index)=>[
    name,index ? samples.filter(sample=>sample.results[index].active).length : "—",
    pct(mean(samples.map(sample=>sample.results[index].point.gain)))
  ]);
  const startName = mode===0?"入选日收盘":mode<4?"首次回调至 "+names[mode]+" 附近":"回调时 MA20 乖离率 "+names[mode];
  const stillOpen = samples.filter(sample=>!sample.row.trigger && sample.row.status!=="completed").length;
  const exitTable = samples.length ? table(["卖出规则","主动止盈","平均涨跌"],exits)+
    `<p class="note">原止损规则不变。基准中有 ${stillOpen} 条仍在跟踪，暂按最新收盘计算。</p>` :
    `<p class="detail">这个条件下暂时没有买点后仍有行情的记录。</p>`;
  return overview+qualityPage(true)+`<section class="grid">
    <article><h2>回调后表现</h2><p class="note">选一个起点，查看对应的止盈对比。</p>
    ${table(["起点","样本","涨超 5%","涨超 10%"],entryRows.slice(0,4),mode)}
    <details id="bias" ${mode>=4?"open":""}><summary>按 MA20 乖离率查看</summary>
    ${table(["乖离率","样本","涨超 5%","涨超 10%"],entryRows.slice(4),mode-4)}</details>
    <p class="note">回调暂按收盘下跌且距均线不超过 1% 统计。仅计起点后有行情的记录。</p></article>
    <article id="comparison" aria-live="polite"><div class="row"><h2>止盈对比</h2><small>${samples.length} 条</small></div>
    <p class="note">起点 · ${startName}</p>${exitTable}</article></section>
    <div class="more"><small>样本较少，收盘涨跌不代表实际成交收益。</small>
    <a href="?full=1&amp;start=${mode}">查看参数与逐笔明细 →</a></div>`;
}

function draw() {
  if (simple) {
    const expanded = document.getElementById("qualityDetails")?.open;
    screen.innerHTML=summaryPage();
    if (expanded) document.getElementById("qualityDetails").open=true;
    return;
  }
  document.getElementById("simpleLink").href="?start="+mode;
  document.querySelectorAll("#modules button").forEach(button=>button.setAttribute("aria-pressed",button.dataset.view===view));
  screen.innerHTML=({quality:qualityPage,entry:entryPage,stop:stopPage,profit:profitPage})[view]();
}
document.getElementById("stamp").textContent=["收盘日 "+market.as_of,...notes].join(" · ");
if (simple) {
  document.querySelector("footer").hidden=true;
} else {
  document.querySelector("header").insertAdjacentHTML("afterend",'<a id="simpleLink" href="?">← 返回简版</a>');
}
document.getElementById("modules").addEventListener("click",event=>{
  if (!event.target.dataset.view) return;
  view=event.target.dataset.view;
  draw();
});
screen.addEventListener("click",event=>{
  if (simple) {
    const start=event.target.dataset.start;
    if (start===undefined) return;
    mode=Number(start);
    draw();
    screen.querySelector('[data-start="'+mode+'"]').focus({preventScroll:true});
    if (window.matchMedia("(max-width: 900px)").matches) {
      document.getElementById("comparison").scrollIntoView({block:"nearest"});
    }
    return;
  }
  const {entry,focus}=event.target.dataset;
  if (entry) {
    mode=Number(entry);
    view="profit";
    window.scrollTo(0,0);
  } else if (focus) selected=Number(focus);
  else return;
  focusKey="";
  draw();
});
screen.addEventListener("change",event=>{
  const control=event.target;
  focusKey="";
  if (control.id==="mode") mode=Number(control.value);
  else if (control.id==="case") focusKey=control.value;
  else if (control.dataset.rule) {
    selected=Number(control.dataset.rule);
    choices[selected]=Number(control.value);
  }
  draw();
});
draw();
}
showReview().catch(error=>{
  document.getElementById("stamp").textContent="复盘数据读取失败，请刷新重试";
  console.error(error);
});
