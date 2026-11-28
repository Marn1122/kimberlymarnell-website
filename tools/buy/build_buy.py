# Builds dist/buy.js: painting view + checkout. Data: Artwork Archive (aa.json), site prices/series (works.json), photos (views.json).
import json, re
D=__import__('os').path.join(__import__('os').path.dirname(__file__),'..','..','dist')+'/'
aa=json.load(open(__import__('os').path.join(__import__('os').path.dirname(__file__),'aa.json'))); W={w['slug']:w for w in json.load(open(__import__('os').path.join(__import__('os').path.dirname(__file__),'works.json')))}; V=json.load(open(__import__('os').path.join(__import__('os').path.dirname(__file__),'views.json')))
KEY={'queen-of-the-night':'91028cd1413748419e020d2d4b60667d','golden-hour':'8698eec1870a433f9008e3293f392963','take-me-back':'b8f4179cad2f44e797e10085c0237dcb',
 'going-home':'2499c431a8884d76ba2bc0ab5b51a43b','my-body':'93d40d6841584ba5823933ab5fdc313a','the-comfort-of-frosting':'bc24fd5b4349443fb54e446239c274a7',
 'appealing-tides-of-excess':'23d07117242f4d06b17e5237744458a2','new-beginnings':'e8ed01d5c72a438dbf43207e64272a56','flourish':'bb693256e8b243949bc29787ff58d15d',
 'impossible-traffic':'b247ba669f7e40d7af80056336f0a284','comfy':'69a5b6e71e0b4080bb9dea0b92bc9cb2','look-me-in-the-eye':'313a43052f984c728d1f2ea5e4bb782a',
 'blue-vibes':'7907f98280ba4642807ad86fb5ac9ae3','communion-with-the-earth':'communion','ghostly-glow':'ghostly-glow','beautiful-wall-flower':'beautiful-wall-flower','before-the-taste':'before-the-taste'}
SERIES_LINK={'A Field of Forgotten Things':'series-a-field-of-forgotten-things.html','Timeless Monochrome Portraits':'series-timeless-monochrome-portraits.html','West Coast':'series-west-coast.html','Time for Something for You':'series-time-for-something-for-you.html'}
PAGES={'queen-of-the-night','golden-hour','take-me-back','going-home','flourish','communion-with-the-earth'}
SHOWS={
 'look-me-in-the-eye':[{'t':'BOAPS Fall 2026 · Biafarin Open Art Prize','sub':'Online group exhibition · on view until Jan 15, 2027','url':'https://www.biafarin.com/boaps2026fall?name=kimberly-marnell'},
                       {'t':'Exposed 2024','sub':'Exhibizone · online group exhibition, Nov 2024 – Jan 2025','url':'https://www.exhibizone.com/exposed2024?name=kimberly-marnell'}],
 'impossible-traffic':[{'t':'Vivere 2025','sub':'Gallerium · online group exhibition, Dec 2025 – Feb 2026','url':'https://www.gallerium.art/vivere-2025?name=kimberly-marnell'}],
 'appealing-tides-of-excess':[{'t':'Hope 2026','sub':'Gallerium · online group exhibition, Aug – Oct 2026','url':'https://www.gallerium.art/hope-2026?name=kimberly-marnell'},
                              {'t':'Scenerium 2025','sub':'Gallerium · online group exhibition, Jan – Mar 2025','url':'https://www.gallerium.art/scenerium-2025?name=kimberly-marnell'}],
 'take-me-back':[{'t':'Chaos and Harmony 2025','sub':'Exhibizone · online group exhibition, Dec 2024 – Feb 2025','url':'https://www.exhibizone.com/cah2025?name=kimberly-marnell'}],
 'flourish':[{'t':'Artistonish · Issue #52','sub':'Contemporary art magazine, November 2024','url':'https://www.artistonish.com/november2024?name=kimberly-marnell'}],
 'going-home':[{'t':'The Penn Journal of Arts and Sciences','sub':'Selected for the Winter 2027 issue (print and online, January 2027)','url':''}],
}
def medium(m):
    m=m.strip(); m=re.sub(r'\bOn\b','on',m); m=re.sub(r'\bOf\b','of',m)
    return m[0].upper()+m[1:].replace(' Canvas',' canvas').replace(' Linen',' linen').replace(' Paper',' paper').replace(' Cotton',' cotton')
def size(s):
    n=[x for x in re.findall(r'[\d.]+',s)]
    h,w=n[0],n[1]; d=float(n[2]) if len(n)>2 else 0
    out=f'{h} × {w} in (height × width)'
    if d>=0.5: out=f'{h} × {w} × {n[2]} in (height × width × depth)'
    return out
def clean_desc(slug,t):
    t=t.split('\n\nNotes\n')[0]
    if slug=='appealing-tides-of-excess': t=t.split('\n\n',1)[1]
    if slug=='the-comfort-of-frosting': t=t.split('\n\n',1)[1]
    return [p.strip() for p in re.split(r'\n\s*\n',t) if p.strip()]
INFO={}
for slug,a in aa.items():
    w=W[slug]; k=KEY[slug]
    price=int(w['p'][1:].replace(',','')) if w['p'].startswith('$') else 0
    year=re.search(r'\d{4}',a['date']).group(0)
    med=medium(a['medium'])
    if slug=='appealing-tides-of-excess': med='Watercolor on paper'
    sig=a.get('sig')
    details=[('Artist','Kimberly Marnell · Irvine, California'),('Medium',med),('Size',size(a['size'])),('Year',year),('Series',w['series'])]
    if sig:
        parts=[x.strip() for x in sig.split('\n') if x.strip()]
        details.append(('Signature', parts[0]+(' · '+parts[1][0].lower()+parts[1][1:] if len(parts)>1 else '')))
    if a.get('cond'): details.append(('Condition',a['cond']))
    if slug=='before-the-taste':
        details.append(('Type','Functional art: hand-built side table with hardwood top, hidden storage and wheels'))
    else:
        details.append(('Framing','Offered unframed'))
        details.append(('Authenticity','One of a kind, with a signed certificate of authenticity'))
    if slug=='ghostly-glow': details.append(('Purchase','Through Saatchi Art, which handles checkout and shipping'))
    elif slug!='before-the-taste': details.append(('Shipping','Free and insured within the US'))
    other={'ghostly-glow':'saatchi','beautiful-wall-flower':'reserve','before-the-taste':'inquire'}.get(slug)
    desc=clean_desc(slug,a['desc'])
    v=V[slug]
    photos=[{'src':x['src'],'alt':x['alt'],'cap':x['cap']} for x in v['v']]
    sumline=f"{med} · {size(a['size']).split(' (')[0]} · {year}"
    item={'t':w['t'],'slug':slug,'p':price,'series':w['series'],'seriesLink':SERIES_LINK.get(w['series'],''),'sum':sumline,'desc':desc,
          'lead':slug=='communion-with-the-earth','details':details,'shows':SHOWS.get(slug,[]),'photos':photos,'note':v.get('note',''),
          'page':slug+'.html' if slug in PAGES else ''}
    if slug=='beautiful-wall-flower': item['alias']=['flower-power']; item['p']=0
    if other: item['other']=other
    if slug=='ghostly-glow': item['url']='https://www.saatchiart.com/art/Painting-Ghostly-Glow/1035491/14328681/view'
    if slug=='communion-with-the-earth': item['invoice']=True
    INFO[k]=item
js=open(__import__('os').path.join(__import__('os').path.dirname(__file__),'buy_logic.js')).read().replace('__INFO__',json.dumps(INFO,ensure_ascii=False,indent=0))
open(D+'buy.js','w').write(js)
print('works',len(INFO),'bytes',len(js))
