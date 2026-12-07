import json,urllib.request
def supertrend(c,period=10,mult=3.0):
    n=len(c)
    tr=[c[0][2]-c[0][3]]+[max(c[i][2]-c[i][3],abs(c[i][2]-c[i-1][4]),abs(c[i][3]-c[i-1][4])) for i in range(1,n)]
    atr=[None]*n; atr[period-1]=sum(tr[:period])/period
    for i in range(period,n): atr[i]=(atr[i-1]*(period-1)+tr[i])/period
    fu=[None]*n; fl=[None]*n; st=[None]*n; up=[None]*n
    for i in range(period-1,n):
        hl2=(c[i][2]+c[i][3])/2; bu=hl2+mult*atr[i]; bl=hl2-mult*atr[i]
        if i==period-1: fu[i],fl[i],up[i]=bu,bl,True
        else:
            fu[i]=bu if (bu<fu[i-1] or c[i-1][4]>fu[i-1]) else fu[i-1]
            fl[i]=bl if (bl>fl[i-1] or c[i-1][4]<fl[i-1]) else fl[i-1]
            up[i]=True if c[i][4]>fu[i-1] else False if c[i][4]<fl[i-1] else up[i-1]
        st[i]=fl[i] if up[i] else fu[i]
    return st,up,atr
def reject_a(c,period=10,mult=3.0,lookback=3,near=0.25):
    if len(c)<period+3: return False,"data kurang (%d candle)"%len(c)
    st,up,atr=supertrend(c,period,mult); i=len(c)-1
    if not up[i]: return False,"tren turun (garis merah)"
    if not (c[i][4]>st[i]): return False,"close di bawah garis"
    for k in range(i,max(i-lookback,period-1)-1,-1):
        if up[k] and c[k][3]<=st[k]+near*atr[k] and c[k][4]>st[k]:
            return True,"pantulan: candle -%d low %.8g dekat garis %.8g close %.8g"%(i-k,c[k][3],st[k],c[k][4])
    return False,"tren naik tapi tidak menyentuh garis (low %.8g garis %.8g)"%(c[i][3],st[i])
def fetch(pool,limit=100):
    u="https://api.geckoterminal.com/api/v2/networks/solana/pools/%s/ohlcv/minute?aggregate=5&limit=%d"%(pool,limit)
    d=json.load(urllib.request.urlopen(urllib.request.Request(u,headers={"Accept":"application/json"}),timeout=10))
    L=sorted(d["data"]["attributes"]["ohlcv_list"],key=lambda x:x[0]); return [[float(v) for v in r] for r in L]
