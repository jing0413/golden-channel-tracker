"""Build the end-of-day snapshot for Golden Channel. No API keys needed."""
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
import json
import math
import os
from pathlib import Path
from functools import lru_cache
import re
import subprocess
import time

CN = timezone(timedelta(hours=8))
FILE = Path('market-data.json')
INDEX = '000001.SH'
MA_PERIODS = (5, 10, 20, 30, 60)


@lru_cache(maxsize=512)
def download(url):
    # Only retry transient errors. A denied request goes to the other provider.
    args = ['curl','-fsS','--compressed','--max-time','14','--connect-timeout','6',
            '--retry','1','--retry-delay','2','--retry-max-time','22',url]
    body = subprocess.check_output(args, timeout=41, stderr=subprocess.PIPE)
    return body


def fetch(url):
    return json.loads(download(url))


def number(v, minimum=0):
    n = float(v)
    if not math.isfinite(n) or n <= minimum:
        raise ValueError('invalid quote')
    return n


def east(sym, begin, end, adj):
    secid = ('1.' if sym.endswith('.SH') else '0.') + sym[:6]
    j = fetch('https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=' + secid +
              '&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61'
              f'&klt=101&fqt={2 if adj else 0}&beg={begin.replace("-","")}&end={end.replace("-","")}')
    data = j['data']
    if data['code'] != sym[:6] or int(data['market']) != int(secid[0]):
        raise ValueError('wrong instrument')
    prices, pct = {}, {}
    for line in data['klines']:
        row = line.split(',')
        day = date.fromisoformat(row[0]).isoformat()
        if begin <= day <= end:
            prices[day] = number(row[2])
            if not adj and row[8] not in ('-', ''):
                pct[day] = number(row[8],-101)
    return prices, pct


def tencent(sym, begin, end, adj):
    code = sym[-2:].lower()+sym[:6]
    url = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param='
    data = fetch(f'{url}{code},day,{begin},{end},500,' + ('hfq' if adj else ''))['data'][code]
    bars = data['hfqday' if adj else 'day']
    prices = {date.fromisoformat(r[0]).isoformat():number(r[2]) for r in bars if begin<=r[0]<=end}
    q = data.get('qt',{}).get(code) or []
    pct = {}
    if len(q)>32 and q[2]==sym[:6]:
        day = datetime.strptime(q[30][:8],'%Y%m%d').date().isoformat()
        if day in prices and abs(prices[day]-float(q[3]))<0.005:
            pct[day] = number(q[32],-101)
    return prices, pct


@lru_cache(maxsize=256)
def sina_raw(code):
    return fetch('https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/'
                 'CN_MarketData.getKLineData?symbol='+code+'&scale=240&ma=no&datalen=250')


def sina(sym, begin, end, adj):
    code = sym[-2:].lower()+sym[:6]
    bars = sina_raw(code)
    raw = {date.fromisoformat(r['day']).isoformat():number(r['close']) for r in bars}
    points = {d:c for d,c in raw.items() if begin<=d<=end}
    if sym==INDEX:
        return points, {}
    content=download('https://finance.sina.com.cn/realstock/company/'+code+'/hfq.js').decode('utf-8')
    prefix='var '+code+'hfq='
    if not content.startswith(prefix):
        raise ValueError('Unexpected factor data')
    parsed,_=json.JSONDecoder().raw_decode(content[len(prefix):])
    factors=sorted([(f['d'],number(f['f'])) for f in parsed['data']],reverse=True)
    def factor(day):
        return next(v for d,v in factors if d<=day)
    if adj:
        return {d:round(c*factor(d),8) for d,c in points.items()}, {}
    # No guessed day return on ex-dividend dates or after missing bars.
    pct={}
    dates=sorted(raw)
    for a,b in zip(dates,dates[1:]):
        if b in points and factor(a)==factor(b):
            pct[b]=round((raw[b]/raw[a]-1)*100,2)
    return points,pct


SOURCES = [('eastmoney',east), ('tencent',tencent), ('sina',sina)]


def calendar(begin, end, known):
    # A halted stock must not change D1, D2, ... for the entire cohort.
    dates = set(known)
    cursor = date.fromisoformat(begin)
    while cursor.isoformat() <= end:
        last = min(cursor+timedelta(days=359), date.fromisoformat(end))
        candidates = []
        for name, provider in SOURCES:
            try:
                points, _ = provider(INDEX, cursor.isoformat(), last.isoformat(), False)
                if not points:
                    continue
                candidates.append(set(points))
                if max(points)==last.isoformat() or (last.weekday()>=5 and date.fromisoformat(max(points))>=last-timedelta(days=2)):
                    break
            except Exception as exc:
                print('Index',name,type(exc).__name__,flush=True)
        if not candidates:
            raise RuntimeError('Trading calendar unavailable. Retaining last published snapshot.')
        dates.update(max(candidates,key=lambda x:(max(x),len(x))))
        cursor = last + timedelta(days=1)
    return sorted(dates)


def moving_averages(raw, adjusted, dates):
    wanted = set(dates)
    sessions = sorted(set(raw) | set(adjusted) | wanted)
    averages = {}
    for count, day in enumerate(sessions, 1):
        if day not in wanted or day not in raw or day not in adjusted:
            continue
        values = []
        for period in MA_PERIODS:
            window = sessions[max(0, count-period):count]
            if len(window) < period or any(session not in raw or session not in adjusted for session in window):
                values.append(None)
                continue
            total = sum(Decimal(str(adjusted[session])) for session in window)
            values.append(float(total * Decimal(str(raw[day])) / (period * Decimal(str(adjusted[day])))))
        averages[day] = values
    return averages


def has_averages(entry, dates):
    averages = entry.get('ma', {})
    return all(day in averages and None not in averages[day] for day in dates)


def collect(task):
    sym, expected, rows, old = task
    first, last = expected[0], expected[-1]
    begin = (date.fromisoformat(first) - timedelta(days=135)).isoformat()
    # Always take the full window from one provider. Never combine adjusted
    # price levels across providers or replace a better history with fewer days.
    choices = {}
    for name,provider in SOURCES:
        try:
            raw,pct = provider(sym, begin, last, False)
            if not raw:
                raise ValueError('no raw prices')
            adj,_ = provider(sym, begin, last, True)
            choices[name] = (raw,pct,adj)
            if sum(day <= first and day in adj for day in raw) >= max(MA_PERIODS) and all(
                    d in raw and d in adj for d in expected) and last in pct and all(
                    abs(raw[r['signal_date']]-float(r['screenshot_close']))<0.005 for r,_ in rows):
                break
        except Exception as exc:
            print(sym,name,type(exc).__name__,flush=True)
    result = {}
    for row, dates in rows:
        d0 = row['signal_date']
        key = d0+'/'+sym
        previous = old.get(key, {})
        existing = previous.get('bars',{})
        best = previous
        for name,(raw,pct,adj) in choices.items():
            if d0 not in raw or abs(raw[d0]-float(row['screenshot_close']))>=0.005:
                continue
            bars = {d:[raw[d],adj[d],pct.get(d)] for d in dates if d in raw and d in adj}
            if d0 not in bars or not set(existing).issubset(bars):
                continue
            if any(abs(existing[d][0]-bars[d][0])>=0.005 for d in existing):
                continue
            if len(bars)<len(best.get('bars',{})):
                continue
            if bars[d0][2] is None:
                bars[d0][2] = float(row['screenshot_daily_pct'])
            for d in bars:
                if bars[d][2] is None and d in existing:
                    bars[d][2] = existing[d][2]
            averages = moving_averages(raw, adj, dates)
            keep_ma = has_averages(best, existing) and not has_averages({'ma':averages}, existing)
            if not existing or set(bars)!=set(existing) or name==previous.get('source') or existing.get(dates[-1],[0,0,None])[2] is None:
                best = {**best, 'source':name, 'bars':bars}
            if not keep_ma and not has_averages(best, dates):
                best = {**best, 'ma':averages, 'ma_source':name}
            if len(bars)==len(dates) and bars[dates[-1]][2] is not None and has_averages(best, dates):
                break
        if best:
            result[key]=best
    time.sleep(0.25)
    return result


def update():
    download.cache_clear()
    sina_raw.cache_clear()
    now = datetime.now(CN)
    cutoff = now.date() - timedelta(days=int((now.hour,now.minute)<(15,15)))
    signals = json.loads(Path('public-signals.json').read_text())['signals']
    old = json.loads(FILE.read_text()) if FILE.is_file() else {}
    existing = old.get('series',{})
    start = min(r['signal_date'] for r in signals)
    end = cutoff.isoformat()
    if start>end and not old:
        raise RuntimeError('No closed sessions yet')
    if old.get('as_of','')>end or start>end:
        raise RuntimeError('Clock predates the saved snapshot or first signal')
    known = old.get('days',[])
    begin = min(start,known[0]) if known else start
    if known and start>=known[0]:
        begin = (date.fromisoformat(known[-1])-timedelta(days=14)).isoformat()
    days = calendar(begin,end,known)
    todo, series, wanted = {}, {}, {}
    if days[-1] < old.get('as_of',''):
        raise RuntimeError('Stale calendar')
    for row in signals:
        d0, sym = row['signal_date'],row['symbol']
        if not re.fullmatch(r'[0-9]{6}\.(SH|SZ|BJ)',sym) or date.fromisoformat(d0).isoformat()!=d0:
            raise ValueError('invalid input')
        key = d0+'/'+sym
        if key in wanted:
            raise ValueError('duplicate signal '+key)
        if d0>end:
            continue
        dates = [d0]+[d for d in days if d>d0][:20]
        wanted[key]=dates
        if key in existing:
            series[key]=existing[key]
        bars = series.get(key,{}).get('bars',{})
        if (len(dates)==21 and all(d in bars for d in dates) and has_averages(existing[key], dates) and
                abs(bars[d0][0]-float(row['screenshot_close']))<0.005 and bars[dates[-1]][2] is not None):
            continue
        if d0 in days:
            todo.setdefault(sym,[]).append((row,dates))
    tasks = [(sym,sorted({d for _,ds in rows for d in ds}),rows,existing) for sym,rows in todo.items()]
    with ThreadPoolExecutor(max_workers=4) as pool:
        for patch in pool.map(collect,tasks):
            series.update(patch)
    missing = []
    for key,dates in wanted.items():
        bars=series.get(key,{}).get('bars',{})
        if any(d not in bars for d in dates) or bars[dates[-1]][2] is None:
            missing.append(key)
    if not series or (days[-1]>old.get('as_of','') and todo and
            not any(days[-1] in entry['bars'] for entry in series.values()) and
            any(days[-1] in ds for ds in wanted.values())):
        raise RuntimeError('No verified new prices. Keeping previous file.')
    if not series or not wanted:
        raise RuntimeError('No verified prices')
    output={'version':1,'as_of':days[-1],'days':days,'series':series,'incomplete':missing}
    stamp=now.isoformat(timespec='seconds')
    if output != {k:v for k,v in old.items() if k!='updated_at'}:
        output['updated_at']=stamp
        tmp=FILE.with_suffix('.tmp')
        tmp.write_text(json.dumps(output,ensure_ascii=False,sort_keys=True,indent=1,allow_nan=False)+'\n')
        tmp.replace(FILE)
    ma_count = sum(has_averages(series.get(key, {}), dates) for key, dates in wanted.items())
    summary=f"Close {days[-1]} | {len(wanted)-len(missing)}/{len(wanted)} complete | MA {ma_count}/{len(wanted)} | checked {stamp}"
    print(summary)
    if os.getenv('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'],'a') as f:
            print(summary,file=f)
    if missing:
        print('::warning::Missing bars, no forward filling: '+', '.join(missing))
    if days[-1] < max(r['signal_date'] for r in signals if r['signal_date']<=end):
        raise RuntimeError('Calendar has not reached the latest signal date')


if __name__=='__main__':
    update()
