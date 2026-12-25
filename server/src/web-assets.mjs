// The stylesheet and the one small script every Conn page loads. Served from /app.css and /app.js,
// so the pages can keep a strict CSP (no inline styles or scripts).
//
// Two themes on one panel. Night: the dark instrument panel. Day: a light, high-contrast version.
// No choice saved: follow the system setting. The header button saves a choice in localStorage.

export const CSS = `
:root{color-scheme:dark;
--bg:#06111b;--bg2:#0a1a28;--grid:rgba(120,170,210,.06);--panel:#0d1e2d;--panel2:#10263a;--edge:#21405a;--rivet:#2c5272;
--text:#e9f0f6;--muted:#93a9bc;--brass:#d4ae62;--brass-ink:#1a1206;--needle:#f3e3b8;--track:#1a3249;--link:#8cc8ff;
--good:#0aac23;--good-ink:#4bd863;--watch:#fbb315;--watch-ink:#fbc444;--alarm:#dc3c3d;--alarm-ink:#ff7b7c;--shadow:rgba(0,0,0,.45)}
:root[data-theme=day]{color-scheme:light;
--bg:#e9eef2;--bg2:#f6f8fa;--grid:rgba(20,60,100,.07);--panel:#ffffff;--panel2:#f3f6f9;--edge:#9fb2c3;--rivet:#b9c8d5;
--text:#0a1824;--muted:#3b5266;--brass:#7c5a12;--brass-ink:#ffffff;--needle:#0a1824;--track:#d9e2ea;--link:#0b5cad;
--good:#0a8a1d;--good-ink:#076b16;--watch:#e09b00;--watch-ink:#7a5000;--alarm:#c62828;--alarm-ink:#a31d1d;--shadow:rgba(20,40,60,.12)}
@media (prefers-color-scheme:light){:root:not([data-theme]){color-scheme:light;
--bg:#e9eef2;--bg2:#f6f8fa;--grid:rgba(20,60,100,.07);--panel:#ffffff;--panel2:#f3f6f9;--edge:#9fb2c3;--rivet:#b9c8d5;
--text:#0a1824;--muted:#3b5266;--brass:#7c5a12;--brass-ink:#ffffff;--needle:#0a1824;--track:#d9e2ea;--link:#0b5cad;
--good:#0a8a1d;--good-ink:#076b16;--watch:#e09b00;--watch-ink:#7a5000;--alarm:#c62828;--alarm-ink:#a31d1d;--shadow:rgba(20,40,60,.12)}}
*{box-sizing:border-box}
html{background:var(--bg)}
body{margin:0;font:16px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--text);min-height:100vh;
background:radial-gradient(1200px 600px at 50% -10%,var(--bg2),transparent 70%),
linear-gradient(var(--grid) 1px,transparent 1px) 0 0/28px 28px,linear-gradient(90deg,var(--grid) 1px,transparent 1px) 0 0/28px 28px,var(--bg)}
a{color:var(--link)}
.top{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:12px 16px;border-bottom:1px solid var(--edge);background:color-mix(in srgb,var(--panel) 88%,transparent);position:sticky;top:0;z-index:2;backdrop-filter:blur(6px)}
.brand{display:flex;align-items:center;gap:8px;font-weight:800;letter-spacing:.14em;text-decoration:none;color:var(--text)}
.brand svg{width:26px;height:26px;fill:none;stroke:var(--brass);stroke-width:2}
.brand small{font-weight:500;letter-spacing:.04em;color:var(--muted)}
nav{display:flex;gap:4px;flex-wrap:wrap;margin-left:auto;align-items:center}
nav a,nav button,.btn{font:inherit;font-size:.92rem;color:var(--text);text-decoration:none;background:transparent;border:1px solid transparent;border-radius:8px;padding:6px 10px;cursor:pointer}
nav a:hover,nav button:hover{border-color:var(--edge)}
nav a[aria-current]{border-color:var(--brass);color:var(--brass)}
nav form{margin:0}
.theme-toggle{display:none;border-color:var(--edge)}
.js .theme-toggle{display:inline-block}
/* ---------- the signed-in nav, option C: see layout() in web.mjs. Phones: the tabs scroll sideways ---------- */
.menu{position:relative}
.menu>summary{list-style:none;cursor:pointer;font-size:.92rem;padding:6px 10px;border:1px solid transparent;border-radius:8px;display:flex;align-items:center;gap:6px;user-select:none}
.menu>summary::-webkit-details-marker{display:none}
.menu>summary::after{content:"";width:6px;height:6px;border-right:2px solid currentColor;border-bottom:2px solid currentColor;transform:translateY(-2px) rotate(45deg);opacity:.7}
.menu[open]>summary::after{transform:translateY(1px) rotate(-135deg)}
.menu>summary:hover,.menu[open]>summary{border-color:var(--edge)}
.menu>summary:focus-visible,nav a:focus-visible,nav button:focus-visible{outline:2px solid var(--brass);outline-offset:2px}
.menu.here>summary{border-color:var(--brass);color:var(--brass)}
.menu .drop{position:absolute;right:0;top:calc(100% + 6px);min-width:210px;margin:0;display:flex;flex-direction:column;align-items:stretch;gap:2px;flex-wrap:nowrap;
background:var(--panel);border:1px solid var(--edge);border-radius:12px;padding:6px;box-shadow:0 12px 28px var(--shadow);z-index:5}
.menu .drop a,.menu .drop button{display:block;width:100%;text-align:left;padding:8px 10px}
.js .menu .drop .theme-toggle{display:block;border-color:transparent}
.menu .drop form{margin:0}
.menu .drop h2{font-size:.7rem;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:var(--muted);margin:6px 10px 2px}
.menu .drop hr{border:0;border-top:1px solid var(--edge);margin:6px 4px;width:auto}
.menu.help>summary{width:32px;height:32px;padding:0;justify-content:center;border-color:var(--edge);border-radius:50%;font-weight:700}
.menu.help>summary::after{display:none}
.uname{max-width:14em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
nav.tools{margin-left:auto;flex-wrap:nowrap}
.tabs{display:flex;flex-wrap:nowrap;gap:2px;margin:0;overflow-x:auto;overflow-y:hidden;scrollbar-width:none;white-space:nowrap;align-items:stretch}
.tabs::-webkit-scrollbar{display:none}
nav.tabs a{flex:none;border:0;border-bottom:2px solid transparent;border-radius:0;color:var(--muted);padding:8px 12px 9px}
nav.tabs a:hover{color:var(--text);border-bottom-color:var(--edge)}
nav.tabs a[aria-current]{color:var(--text);border-bottom-color:var(--brass)}
nav.tabs a:focus-visible{outline-offset:-2px}
.top>.tabs{flex-basis:100%;order:3;margin:2px 0 -12px -12px}
.tabs.sub{border-bottom:1px solid var(--edge);margin:0 0 14px}
.sublabel{flex:none;align-self:center;font-size:.7rem;font-weight:700;letter-spacing:.12em;text-transform:uppercase;color:var(--muted);padding:0 10px 0 0}
nav.tabs a.end{margin-left:auto}
@media (max-width:760px){.top .brand small{display:none}.orgswitch>label>span{display:none}.orgswitch{margin:0;min-width:0}.orgswitch select{max-width:42vw}.uname{max-width:9em}
nav.tabs a.end{margin-left:0}
.tabs{padding-right:28px;-webkit-mask-image:linear-gradient(90deg,#000 calc(100% - 28px),transparent);mask-image:linear-gradient(90deg,#000 calc(100% - 28px),transparent)}}
main{max-width:1180px;margin:0 auto;padding:16px}
.page{max-width:760px}
h1{font-size:1.5rem;margin:6px 0 4px}h2{font-size:1.1rem;margin:22px 0 8px}
.lede{color:var(--muted);margin:0 0 14px}
.card{background:var(--panel);border:1px solid var(--edge);border-radius:14px;padding:16px;margin:12px 0;box-shadow:0 6px 18px var(--shadow)}
.btn{display:inline-block;border-color:var(--edge);background:var(--panel2);padding:10px 14px;font-weight:600}
.btn.primary{background:var(--brass);border-color:var(--brass);color:var(--brass-ink)}
.btn.danger{color:var(--alarm-ink);border-color:var(--alarm)}
.btn:hover{filter:brightness(1.08)}
input,textarea{font:inherit;width:100%;padding:10px;border-radius:8px;border:1px solid var(--edge);background:var(--bg2);color:var(--text);margin-top:6px}
label{display:block;margin:10px 0;font-weight:600}
label small{font-weight:400;color:var(--muted)}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:12px}
.keybox{display:flex;gap:8px;align-items:stretch;flex-wrap:wrap;margin:10px 0}
code,pre{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:.88rem}
code.key,pre{background:var(--bg2);border:1px solid var(--edge);border-radius:8px;padding:10px;overflow-wrap:anywhere;white-space:pre-wrap;flex:1;margin:0;min-width:0}
code.key{font-size:1rem;color:var(--brass)}
.warn{border-left:4px solid var(--watch)}.bad{color:var(--alarm-ink)}.ok{color:var(--good-ink)}
.dim{color:var(--muted)}.small{font-size:.85rem}
.banner{background:var(--panel);border:1px solid var(--watch);border-radius:12px;padding:10px 14px;margin:0 0 14px;display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.banner b{color:var(--watch-ink)}
.banner.needs{display:block}.banner.needs h2{margin:0 0 6px;font-size:1.05rem}
.wiki h2,.wiki h3,.wiki h4{margin:1em 0 .4em}.wiki pre{overflow:auto}.wiki blockquote{margin:0;padding-left:12px;border-left:3px solid currentColor;opacity:.85}
ul.needs{margin:0 0 6px;padding-left:18px}ul.needs li{margin:0 0 6px}
table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:8px 6px;border-bottom:1px solid var(--edge);vertical-align:top}
th{font-size:.8rem;text-transform:uppercase;letter-spacing:.08em;color:var(--muted)}
.steps{display:flex;gap:6px;flex-wrap:wrap;list-style:none;padding:0;margin:0 0 12px}
.steps a{display:inline-block;padding:6px 10px;border:1px solid var(--edge);border-radius:999px;text-decoration:none;color:var(--text);font-size:.88rem}
.steps a[aria-current]{background:var(--brass);color:var(--brass-ink);border-color:var(--brass)}
/* ---------- the board ---------- */
.boardhead{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap;margin-bottom:10px}
.boardhead h1{margin:0}
#stamp{margin-left:auto}
.board{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:12px;align-items:start}
.board>.w{grid-column:span 3}
.w{position:relative;background:linear-gradient(180deg,var(--panel2),var(--panel));border:1px solid var(--edge);border-radius:14px;padding:12px 14px 14px;box-shadow:0 8px 22px var(--shadow),inset 0 1px 0 rgba(255,255,255,.04);min-width:0}
.w::before,.w::after{content:"";position:absolute;top:8px;width:6px;height:6px;border-radius:50%;background:var(--rivet)}
.w::before{left:8px}.w::after{right:8px}
.w h3{margin:0 0 6px;padding:0 10px;font-size:.74rem;letter-spacing:.14em;text-transform:uppercase;color:var(--brass);display:flex;justify-content:space-between;gap:6px}
.wid{color:var(--muted);letter-spacing:0;font-weight:400}
.board>.w-dial{grid-column:span 4}
.board>.w.wide{grid-column:1/-1}
@media (max-width:900px){.board>.w{grid-column:span 6}.board>.w-dial{grid-column:span 6}}
@media (max-width:560px){.board>.w-dial{grid-column:1/-1}}
.big{font-size:2.9rem;font-weight:800;line-height:1.05;margin:6px 0 2px;padding:0 4px}
.big small{font-size:1rem;color:var(--muted)}
.big.z-watch{color:var(--watch-ink)}
.cap{font-size:.85rem;padding:0 4px;text-align:left}
.w-dial .cap{text-align:center;margin-top:-4px}
.zone{font-weight:700;letter-spacing:.06em;font-size:.78rem;color:var(--muted)}
.zone.z-ok{color:var(--good-ink)}.zone.z-watch{color:var(--watch-ink)}.zone.z-alarm{color:var(--alarm-ink)}
.dial{width:100%;max-width:300px;display:block;margin:0 auto}
.dial .track{fill:none;stroke:var(--track);stroke-width:12;stroke-linecap:round}
.dial .band{fill:none;stroke-width:4;opacity:.7}
.dial .val{fill:none;stroke-width:12;stroke-linecap:round}
.dial .z-ok{stroke:var(--good)}.dial .z-watch{stroke:var(--watch)}.dial .z-alarm{stroke:var(--alarm)}
.dial .tick{stroke:var(--muted);stroke-width:1.5;opacity:.7}
.dial .needle{stroke:var(--needle);stroke-width:4;stroke-linecap:round}
.dial .needle.idle{opacity:.35}
.dial .hub{fill:var(--brass)}
.dial .dial-num{fill:var(--text);font-size:32px;font-weight:800}
.dial .dial-end{fill:var(--muted);font-size:10px}
.ranks{list-style:none;padding:0;margin:4px 0 0}
.ranks li{display:grid;grid-template-columns:28px 1fr auto;grid-template-rows:auto auto;column-gap:10px;align-items:center;padding:6px 0;border-bottom:1px solid var(--edge)}
.ranks li:last-child{border-bottom:0}
.pos{grid-row:1/3;width:26px;height:26px;border-radius:50%;display:grid;place-items:center;font-weight:800;font-size:.85rem;border:1px solid var(--edge);color:var(--muted)}
.pos.p1{background:var(--brass);color:var(--brass-ink);border-color:var(--brass)}
.who{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.score{font-weight:800}
.bar{grid-column:2/4;width:100%;height:6px;display:block;margin-top:4px}
.bar-bg{fill:var(--track)}.bar-fg{fill:var(--brass)}
.gears{list-style:none;padding:0;margin:4px 0 0;display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:10px}
.gears li{display:flex;gap:10px;align-items:center;background:var(--bg2);border:1px solid var(--edge);border-radius:12px;padding:10px;font-size:.9rem}
.gears li.flagged{border-left:4px solid var(--watch)}
.gear{width:52px;height:52px;flex:none}
.gear path{fill:var(--muted);transform-origin:30px 30px}
.g-working .gear path{fill:var(--brass);animation:spin 5s linear infinite}
.g-idle .gear path{fill:var(--good)}
.g-silent .gear path{fill:var(--alarm)}
.g-capped .gear path{fill:var(--alarm)}.g-capped .state{color:var(--alarm-ink);font-weight:700}
.g-waiting{opacity:.7}
.g-working .state{color:var(--brass)}.g-idle .state{color:var(--good-ink)}.g-silent .state{color:var(--alarm-ink);font-weight:700}
@keyframes spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.g-working .gear path{animation:none}}
.log{list-style:none;padding:0;margin:4px 0 0}
.log li{display:grid;grid-template-columns:12px 1fr auto;gap:10px;align-items:baseline;padding:6px 0;border-bottom:1px dashed var(--edge);font-size:.92rem}
.log li:last-child{border-bottom:0}
.log i{width:9px;height:9px;border-radius:50%;background:var(--muted);display:inline-block}
.log .t-good i{background:var(--good)}.log .t-watch i{background:var(--watch)}.log .t-alarm i{background:var(--alarm)}
.log small{color:var(--muted);white-space:nowrap}
.empty{color:var(--muted);margin:6px 4px}
@media (max-width:420px){main{padding:10px}.big{font-size:2.4rem}.top{padding:10px}}
.page.wide{max-width:1100px}
.checks{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:4px 14px;margin:6px 0 10px;padding:0;border:0}
.checks legend{font-weight:600;padding:0;margin-bottom:4px}
.checks label{display:flex;align-items:flex-start;gap:8px;font-weight:400;margin:4px 0}
.checks input{width:auto;margin:3px 0 0;accent-color:var(--brass)}
.tag{display:inline-block;font-size:.78rem;padding:1px 7px;border:1px solid var(--edge);border-radius:999px;background:var(--panel2);color:var(--muted);margin:2px 2px 0 0}
.tag.ok{color:var(--good-ink);border-color:var(--good)}.tag.wait{color:var(--watch-ink);border-color:var(--watch)}
.tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(120px,1fr));gap:10px;margin:12px 0}
.tile{background:var(--panel);border:1px solid var(--edge);border-radius:12px;padding:10px 12px}
.tile b{display:block;font-size:1.7rem;color:var(--brass)}.tile span{color:var(--muted);font-size:.85rem}
.filters{display:flex;flex-wrap:wrap;gap:10px;align-items:flex-end}.filters label{margin:0;flex:1 1 160px}
select{font:inherit;width:100%;padding:10px;border-radius:8px;border:1px solid var(--edge);background:var(--bg2);color:var(--text);margin-top:6px}
.val{max-width:320px;overflow-wrap:anywhere}
/* ---------- organizations and the audit trail ---------- */
.orgswitch{display:flex;align-items:center;gap:6px;margin:0 6px 0 0}
.orgswitch label{display:flex;align-items:center;gap:6px;margin:0}
.orgswitch select{width:auto;margin:0;padding:6px 8px;border-color:var(--brass);color:var(--brass);font-weight:700}
.js .orgswitch button{display:none}
.btn.small{padding:6px 10px}
.orgs{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:14px;margin:12px 0}
.orgcard{position:relative;background:linear-gradient(180deg,var(--panel2),var(--panel));border:1px solid var(--edge);border-radius:14px;padding:14px;box-shadow:0 8px 22px var(--shadow)}
.orgcard.cur{border-color:var(--brass)}
.orgcard h2{margin:0 0 2px;font-size:1.05rem;letter-spacing:.12em;text-transform:uppercase;color:var(--brass);display:flex;justify-content:space-between;gap:8px;align-items:baseline}
.orgcard .score4{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin:10px 0}
.orgcard .score4 div{background:var(--bg2);border:1px solid var(--edge);border-radius:10px;padding:8px 6px;text-align:center}
.orgcard .score4 b{display:block;font-size:1.8rem;line-height:1.1;font-variant-numeric:tabular-nums}
.orgcard .score4 span{font-size:.72rem;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.orgcard .alarm b{color:var(--alarm-ink)}.orgcard .watch b{color:var(--watch-ink)}.orgcard .good b{color:var(--good-ink)}
.orgcard .row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.orgcard .orgkey{border-top:1px solid var(--edge);margin-top:12px;padding-top:10px}
.orgcard .orgkey h3{margin:0 0 4px;font-size:.8rem;letter-spacing:.1em;text-transform:uppercase;color:var(--muted)}
.orgcard .orgkey p{margin:4px 0}
.totals{border-color:var(--brass)}
.audit td{font-size:.88rem}.audit code{font-size:.8rem;overflow-wrap:anywhere}
.chg{display:block;color:var(--muted);font-size:.8rem;overflow-wrap:anywhere;max-width:340px}
.cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:14px;margin:12px 0;align-items:start}
@media (max-width:900px){.cols{grid-template-columns:1fr}}
.col{background:var(--panel);border:1px solid var(--edge);border-radius:14px;padding:12px;box-shadow:0 6px 18px var(--shadow)}
.col h2{margin:0 0 2px;font-size:1rem;letter-spacing:.12em;text-transform:uppercase;color:var(--brass)}
.col.live h2{color:var(--good-ink)}.col.built h2{color:var(--good-ink);opacity:.8}
.ritem{background:var(--bg2);border:1px solid var(--edge);border-radius:10px;padding:10px 12px;margin:10px 0}
.ritem h3{margin:0 0 4px;font-size:1rem}.ritem p{margin:0 0 8px;color:var(--muted);font-size:.9rem}
.ritem .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.srcgrant{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:4px 0 10px}.srcgrant .gname{min-width:110px}.srcgrant select{width:auto;margin:0;padding:6px 8px}.srckey{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:0 0 8px}.srckey input{width:auto;min-width:160px;margin:0}
.votes{font-variant-numeric:tabular-nums;font-weight:700}
.btn.on{border-color:var(--brass);color:var(--brass)}
.promise{margin:0;padding-left:1.2em}.promise li{margin:6px 0}
.radios{display:flex;gap:10px;flex-wrap:wrap;border:0;padding:0;margin:8px 0}.radios label{display:flex;gap:6px;align-items:center;font-weight:600}
.radios input{width:auto;margin:0}
.foot{max-width:1100px;margin:24px auto;padding:12px 16px;border-top:1px solid var(--edge);color:var(--muted);font-size:.88rem;display:flex;gap:14px;flex-wrap:wrap}
details.inactive summary{cursor:pointer;font-weight:700}
/* ---------- the public landing page and sign-up ---------- */
.land{max-width:980px;margin:0 auto}
.hero{display:grid;grid-template-columns:minmax(0,1.5fr) minmax(0,1fr);gap:20px;align-items:start;margin:10px 0 8px}
.hero h1{font-size:2.3rem;line-height:1.1;margin:8px 0 10px}
.hero .lede{font-size:1.12rem;color:var(--text)}
.pill{display:inline-block;font-size:.8rem;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--brass);border:1px solid var(--brass);border-radius:999px;padding:3px 10px}
.pains{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.pains .card{margin:0}.pains h3{margin:0 0 6px;font-size:1rem}.pains p{margin:6px 0 0}
.pains .fix{border-top:1px solid var(--edge);padding-top:8px;margin-top:10px}
.how{counter-reset:how;list-style:none;padding:0;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
.how li{counter-increment:how;background:var(--panel);border:1px solid var(--edge);border-radius:14px;padding:14px}
.how li::before{content:counter(how);display:grid;place-items:center;width:30px;height:30px;border-radius:50%;background:var(--brass);color:var(--brass-ink);font-weight:800;margin-bottom:8px}
.duo{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}.duo .card{margin:0}
.sig{color:var(--muted);font-style:italic}
.hp{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}
label.optin{display:flex;align-items:flex-start;gap:8px;font-weight:400;margin:6px 0 10px}label.optin input{width:auto;margin:3px 0 0;accent-color:var(--brass)}
@media (max-width:760px){.hero,.pains,.how,.duo{grid-template-columns:1fr}.hero h1{font-size:1.8rem}}
/* Classes for what used to be inline styles: the page CSP (style-src 'self') blocks style attributes. */
label.check{gap:8px}label.check input{width:auto;margin:0}
img.preview{max-width:100%;max-height:360px;border-radius:8px;border:1px solid var(--edge)}
.row.spread{justify-content:space-between}
.scroll{overflow:auto;max-height:480px}
input.orgname{width:9em;margin:0}
/* Phones: a wide table (Sources, Database, Audit) scrolls inside its card instead of pushing the page sideways. */
@media (max-width:760px){.card{overflow-x:auto}}
/* The business tables (the corpus): long names wrap, and the wiki list scrolls in its own box. */
.corpus h1,.corpus h2,.corpus p,.corpus .steps a{overflow-wrap:anywhere}.corpus fieldset{min-width:0;border:1px solid var(--edge);border-radius:8px;margin:12px 0}
.corpus td b{overflow-wrap:anywhere}@media (max-width:760px){.corpus td.val{min-width:8.5em}}
.corpus .pick{max-height:180px;overflow-y:auto}.corpus td form{margin:0}
.rights .rl{display:none}.rights th[scope=row]{overflow-wrap:anywhere}.rights select,.rights label{margin:0}
@media (max-width:760px){.rights thead{display:none}.rights,.rights tbody{display:block;width:100%}.rights tr{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:6px 10px;padding:10px 0;border-bottom:1px solid var(--edge)}
.rights th[scope=row]{grid-column:1/-1}.rights td,.rights th{display:block;border:0;padding:0;min-width:0}.rights .rl{display:inline}.rights select{width:100%;min-width:0}}
.colrow{display:flex;gap:10px;align-items:center;margin:0 0 6px}.colrow label{margin:0}.colrow label:first-child{flex:1;min-width:0}.colrow input{margin:0}.colrow .check{white-space:nowrap;font-weight:400}
`;

export const JS = `(function(){
var d=document.documentElement;
try{var saved=localStorage.getItem("conn-theme");if(saved==="day"||saved==="night")d.setAttribute("data-theme",saved);}catch(e){}
d.classList.add("js");
function now(){var a=d.getAttribute("data-theme");if(a)return a;return window.matchMedia&&matchMedia("(prefers-color-scheme: light)").matches?"day":"night";}
function label(){var t=now();document.querySelectorAll(".theme-toggle").forEach(function(b){b.textContent=t==="night"?"\\u2600 Day":"\\u263E Night";b.setAttribute("aria-label","Switch to "+(t==="night"?"day":"night")+" mode");});}
function menus(){return document.querySelectorAll("details.menu[open]");}
document.addEventListener("toggle",function(e){var m=e.target;if(!m.matches||!m.matches("details.menu")||!m.open)return;menus().forEach(function(o){if(o!==m&&!o.contains(m))o.open=false;});},true);
document.addEventListener("click",function(e){menus().forEach(function(m){if(!m.contains(e.target))m.open=false;});});
document.addEventListener("keydown",function(e){if(e.key!=="Escape")return;var open=menus();if(!open.length)return;var last=open[open.length-1];open.forEach(function(m){m.open=false;});var s=last.querySelector("summary");if(s)s.focus();});
document.addEventListener("DOMContentLoaded",function(){
label();
document.querySelectorAll(".top>nav [aria-current],.tabs [aria-current]").forEach(function(a){var s=a.parentNode;if(s.scrollWidth<=s.clientWidth)return;s.scrollLeft+=a.getBoundingClientRect().left-s.getBoundingClientRect().left-(s.clientWidth-a.offsetWidth)/2;});
document.querySelectorAll(".theme-toggle").forEach(function(b){b.addEventListener("click",function(){var n=now()==="night"?"day":"night";d.setAttribute("data-theme",n);try{localStorage.setItem("conn-theme",n);}catch(e){}label();});});
document.querySelectorAll("[data-copy]").forEach(function(btn){btn.addEventListener("click",function(){
var el=document.querySelector(btn.getAttribute("data-copy"));if(!el)return;
var done=function(){btn.textContent="Copied";setTimeout(function(){btn.textContent="Copy";},1600);};
var pick=function(){var r=document.createRange();r.selectNodeContents(el);var s=getSelection();s.removeAllRanges();s.addRange(r);};
if(navigator.clipboard)navigator.clipboard.writeText(el.textContent.trim()).then(done,pick);else pick();});});
document.querySelectorAll("select[data-autosubmit]").forEach(function(s){s.addEventListener("change",function(){if(s.form)s.form.submit();});});
document.querySelectorAll("form[data-confirm]").forEach(function(f){f.addEventListener("submit",function(e){if(!confirm(f.getAttribute("data-confirm")))e.preventDefault();});});
var board=document.getElementById("board");
if(board&&board.getAttribute("data-live")){setInterval(function(){
if(document.hidden)return;
fetch(board.getAttribute("data-live"),{credentials:"same-origin"}).then(function(r){if(r.status===401){location.href="/";return null;}return r.ok?r.text():null;})
.then(function(h){if(typeof h==="string"){board.innerHTML=h;var s=document.getElementById("stamp");if(s)s.textContent="Updated "+new Date().toLocaleTimeString();}}).catch(function(){});
},20000);}
});})();
`;
