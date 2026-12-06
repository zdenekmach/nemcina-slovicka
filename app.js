'use strict';

/* ------------------------------------------------------------------
   Slovíčka — němčina
   Statická PWA. Data v decks/*.json, postup v localStorage.
   Opakování: Leitnerovy krabičky, pět přihrádek.
   Každá kombinace (karta, režim) má vlastní přihrádku — člen se učí
   jinak rychle než samotné slovo.
   ------------------------------------------------------------------ */

const STORE_KEY = 'nem-slovicka-v1';
const INTERVALS = [0, 1, 3, 7, 16];   // dny do dalšího opakování pro box 1..5
const SET_TARGET = 15;                // kolik slov zhruba do jedné učící sady
const SESSION_MAX = 24;               // kolik položek nejvýš v jednom sezení
const NEW_PER_SESSION = 8;            // kolik z toho smí být úplně nových

const MODES = {
  recall:    { label: { text: 'Napiš německy', choice: 'Jak je německy' } },
  recognize: { label: { text: 'Co to znamená', choice: 'Co to znamená'   } },
  article:   { label: { text: 'Který člen',    choice: 'Který člen'      } },
  plural:    { label: { text: 'Napiš množné číslo', choice: 'Množné číslo' } },
};

// Psaní je na učení účinnější, ale na startu je to zeď. Výchozí je proto
// výběr z možností a psaní se zapíná v nastavení na úvodní obrazovce.
function inputKind(mode, it) {
  // Gramatika si způsob odpovědi nese v datech: skládání ze slov (order),
  // psaní tvaru slovesa (text), jinak výběr. Nastavení psaní se jí netýká.
  if (isDrill(mode)) return (it && drillOf(it).kind) || 'choice';
  if (mode === 'article') return 'article';
  if (mode === 'recognize') return 'choice';
  return state.settings.typing ? 'text' : 'choice';
}

/* ---------- stav ---------- */

let state = load();
let decks = [];          // [{id, name, area, group, cards:[...]}]
let groups = [];         // [{id, area, name, topic}] — lekce a témata, v pořadí zobrazení
let cardIndex = {};      // "deckId:cardId" -> karta
let session = null;

function load() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const s = Object.assign({ progress: {}, streak: { last: null, days: 0 } }, JSON.parse(raw));
      s.settings = Object.assign({ typing: false }, s.settings);
      s.seen = s.seen || {};
      return s;
    }
  } catch (e) { /* privátní okno nebo vyčištěná data */ }
  return { progress: {}, streak: { last: null, days: 0 }, settings: { typing: false }, seen: {} };
}

function save() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); }
  catch (e) { /* postup se neuloží, procvičovat ale jde dál */ }
}

// Den se počítá v místním čase, ne v UTC. toISOString() vrací UTC, takže
// mezi půlnocí a druhou ranní by systém tvrdil, že je pořád včera, a karty
// splatné na dnešek by naskočily podruhé.
function dayStamp(d) {
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

const today = () => dayStamp(new Date());

function addDays(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return dayStamp(d);
}

/* ---------- model ---------- */

// Co se zkouší. Zbylé režimy jsou hotové a otestované, jen se zatím
// nenasazují — člen a množné číslo si zatím prohlíží v učícím režimu.
// Vrátit je zpátky znamená dopsat je do tohohle seznamu.
const QUIZ_MODES = ['recognize'];

// Které otázky dávají u téhle karty smysl. `modes` je tu proto, aby šlo
// ověřit i chování režimů, které zrovna nejsou zapnuté.
function modesFor(card, modes = QUIZ_MODES) {
  // Gramatická karta nese vlastní otázky a QUIZ_MODES se jí netýká.
  if (card.drills) return card.drills.map(d => 'd:' + d.id);
  const m = [];
  if (modes.includes('recall')) m.push('recall');
  if (modes.includes('recognize')) m.push('recognize');
  if (modes.includes('article') && card.article) m.push('article');
  if (modes.includes('plural') && card.plural && card.plural !== card.de) m.push('plural');
  return m;
}

const key = (deckId, cardId, mode) => `${deckId}:${cardId}:${mode}`;

// Otázka z gramatiky: zadání, správná odpověď a špatné možnosti jsou
// napsané v datech, nic se z nich neodvozuje.
const isDrill = mode => String(mode).startsWith('d:');
const drillOf = it => it.card.drills.find(d => 'd:' + d.id === it.mode);

// Správné řešení celé, jak ho ukázat po odpovědi. Věta s mezerou se doplní
// (a na začátku věty dostane velké písmeno), jinak zadání → odpověď.
function drillFull(d) {
  if (d.full) return d.full;            // věta, kterou nejde složit prostým dosazením („–", „Sie (ona)")
  if (!d.prompt.includes('___')) return `${d.prompt} → ${d.answer}`;
  const full = d.prompt.replace('___', d.answer);
  return full.charAt(0).toUpperCase() + full.slice(1);
}

/* ---------- podstatné jméno: člen a množné číslo ---------- */

// Plurál se ukazuje i se členem, protože v množném čísle je vždy „die".
// Shodný tvar (der Computer → die Computer) se ukazuje taky — i to je
// informace. Prázdno nastane jen u slov, která nejsou podstatná jména.
function pluralLabel(c) {
  if (c.pos !== 'noun') return '';
  if (c.only === 'pl') return 'jen množné číslo';
  if (c.only === 'sg') return 'jen jednotné číslo';
  return c.plural ? `množné číslo: die ${c.plural}` : '';
}

/* ---------- skládání otázky ze slov ---------- */

// Porovnává se pořadí slov, ne velká písmena ani otazník. Uzná se odpověď
// i každá varianta z `accept` (Hörst du Musik gern? = Hörst du gern Musik?).
// Čárka na kartičkách není („Nein, ich …" → nein · ich), tak se nesmí počítat ani tady.
const orderKey = s => String(s).toLowerCase().replace(/[?!,]|\.(?!\d)/g, ' ').trim().split(/\s+/).join(' ');

function orderVerdict(d, built) {
  const given = orderKey(built.join(' '));
  return [d.answer, ...(d.accept || [])].some(a => orderKey(a) === given) ? 'ok' : 'no';
}

// Kartičky zamíchané tak, aby nevyšly rovnou ve správném pořadí.
function orderTiles(d) {
  const tiles = [...d.tiles];
  if (tiles.length < 2) return tiles;
  for (let i = 0; i < 20; i++) {
    shuffle(tiles);
    if (orderVerdict(d, tiles) === 'no') break;
  }
  return tiles;
}

// Složená věta, jak se ukáže: velké první písmeno, na konci otazník
// nebo tečka podle toho, co se skládá (`end` v datech, výchozí „?").
function orderSentence(built, end = '?') {
  const s = built.join(' ');
  return s ? s.charAt(0).toUpperCase() + s.slice(1) + end : '';
}

/* ---------- přesun karet mezi balíčky ---------- */

// Karta přesunutá do jiného balíčku nese `from` — id balíčku, kde byla dřív.
// Postup je uložený pod `balíček:karta:…`, takže bez převodu by se karta
// tvářila jako nová a dítě by přišlo o to, co už umí. Převod je idempotentní:
// co už na novém místě je, nepřepisuje.
function migrateMoved() {
  let changed = false;
  for (const d of decks) for (const c of d.cards) {
    if (!c.from || c.from === d.id) continue;
    const oldPrefix = `${c.from}:${c.id}:`;
    for (const k of Object.keys(state.progress)) {
      if (!k.startsWith(oldPrefix)) continue;
      const nk = `${d.id}:${c.id}:` + k.slice(oldPrefix.length);
      if (!state.progress[nk]) state.progress[nk] = state.progress[k];
      delete state.progress[k];
      changed = true;
    }
    const oldSeen = seenKey(c.from, c.id);
    if (state.seen[oldSeen]) {
      state.seen[seenKey(d.id, c.id)] = true;
      delete state.seen[oldSeen];
      changed = true;
    }
  }
  if (changed) save();
  return changed;
}

/* ---------- učící sady ---------- */

// Balíček po čtyřiceti osmi slovech se nedá projít najednou. Krájí se proto
// na sady kolem patnácti slov — rovnoměrně, ať poslední sada nezbude na tři
// slova. Dělení jde po pořadí v balíčku, takže sada drží slova z jedné části
// učebnice pohromadě.
function setsFor(deck) {
  const n = deck.cards.length;
  const count = Math.max(1, Math.round(n / SET_TARGET));
  const sets = [];
  let from = 0;
  for (let i = 0; i < count; i++) {
    const to = Math.round(n * (i + 1) / count);
    sets.push({ index: i, from, to, cards: deck.cards.slice(from, to) });
    from = to;
  }
  return sets;
}

// „Prošel jsem si to" není totéž co „umím to", proto vlastní záznam vedle
// krabiček. Krabičky patří zkoušení, tohle učení.
const seenKey = (deckId, cardId) => `${deckId}:${cardId}`;
const hasSeen = (deckId, cardId) => !!state.seen[seenKey(deckId, cardId)];

function markSeen(deckId, cardId) {
  const k = seenKey(deckId, cardId);
  if (state.seen[k]) return;
  state.seen[k] = true;
  save();
}

function setStatus(deckId, set) {
  const seen = set.cards.filter(c => hasSeen(deckId, c.id)).length;
  return { seen, total: set.cards.length, done: seen === set.cards.length };
}

function deckLearned(deck) {
  const sets = setsFor(deck);
  return { done: sets.filter(s => setStatus(deck.id, s).done).length, total: sets.length };
}

function itemState(k) {
  return state.progress[k] || { box: 0, due: today() };
}

function isDue(k) {
  const s = itemState(k);
  return s.box === 0 || s.due <= today();
}

function grade(k, correct) {
  const s = itemState(k);
  const box = correct ? Math.min(5, Math.max(1, s.box) + 1) : 1;
  state.progress[k] = { box, due: addDays(INTERVALS[box - 1]) };
  save();
}

// Na co se otázka ptá a co všechno se má uznat.
function targetFor(it) {
  const c = it.card;
  if (isDrill(it.mode))        return drillOf(it).answer;
  if (it.mode === 'recall')    return c.de;
  if (it.mode === 'recognize') return c.cs;
  if (it.mode === 'article')   return c.article;
  return c.plural;
}

// Kdo u podstatného jména napíše i člen, umí víc, ne míň. „das Videospiel"
// nesmí spadnout jako chyba jen proto, že se ptáme na holé slovo.
function acceptedFor(it) {
  const c = it.card;
  const out = String(targetFor(it) || '').split('/').map(s => s.trim()).filter(Boolean);
  if (it.mode === 'recall' && c.article) {
    for (const a of c.article.split('/')) out.push(`${a.trim()} ${c.de}`);
  }
  if (it.mode === 'plural') out.push(`die ${c.plural}`);
  return out;
}

/* ---------- porovnání odpovědí ---------- */

const strip = s => (s || '')
  .toLowerCase().trim().replace(/\s+/g, ' ')
  .replace(/[.,!?;:]$/, '');

// Zápis bez přehlásek — "gross" místo "groß", "Tuer" místo "Tür".
const deumlaut = s => strip(s)
  .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss');

function levenshtein(a, b) {
  const m = a.length, n = b.length;
  if (Math.abs(m - n) > 2) return 99;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

// Vrací 'ok' | 'umlaut' | 'near' | 'no'.
// Cíl je buď řetězec s variantami přes "/", nebo rovnou pole variant.
function judge(given, target) {
  const alts = (Array.isArray(target) ? target : String(target).split('/'))
    .map(s => String(s).trim()).filter(Boolean);
  if (alts.some(a => strip(given) === strip(a))) return 'ok';
  if (alts.some(a => deumlaut(given) === deumlaut(a))) return 'umlaut';
  const tol = strip(alts[0]).length > 6 ? 2 : 1;
  if (alts.some(a => levenshtein(deumlaut(given), deumlaut(a)) <= tol)) return 'near';
  return 'no';
}

// Psaný tvar slovesa. Překlep se tu neodpouští: „habst" je od „hast" jedno
// písmeno a je to přesně ta chyba, na kterou se otázka ptá. Zápis bez
// přehlásky (moechte, heisst) projde s upozorněním.
function textVerdict(d, given) {
  const v = judge(given, [d.answer]);
  return v === 'near' ? 'no' : v;
}

/* ---------- načtení dat ---------- */

async function loadDecks() {
  const idx = await fetch('decks/index.json').then(r => r.json());
  groups = idx.groups || [];
  decks = await Promise.all(idx.decks.map(async d => {
    const deck = await fetch('decks/' + d.file).then(r => r.json());
    deck.id = deck.id || d.id;
    deck.area = deck.area || d.area || 'vocab';
    deck.lesson = deck.lesson || d.lesson;
    deck.group = deck.group || d.group || null;
    return deck;
  }));
  cardIndex = {};
  for (const d of decks) for (const c of d.cards) cardIndex[`${d.id}:${c.id}`] = c;
}

/* ---------- fronta na dnešek ---------- */

function dueItems(deckIds) {
  const fresh = [], review = [];
  for (const d of decks) {
    if (deckIds && !deckIds.includes(d.id)) continue;
    for (const c of d.cards) {
      for (const mode of modesFor(c)) {
        const k = key(d.id, c.id, mode);
        if (!isDue(k)) continue;
        const item = { k, deckId: d.id, card: c, mode };
        (itemState(k).box === 0 ? fresh : review).push(item);
      }
    }
  }
  return { fresh, review };
}

const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.random() * (i + 1) | 0; [a[i], a[j]] = [a[j], a[i]]; } return a; };

function buildQueue(deckIds) {
  const { fresh, review } = dueItems(deckIds);

  // Nová slova se berou po celých kartách, ať se otázky k jednomu slovu
  // potkají v jednom sezení. Počítá se ale strop v OTÁZKÁCH, ne v kartách —
  // kolik otázek karta zrovna nese, závisí na tom, co je zapnuté v QUIZ_MODES.
  const byCard = {};
  for (const it of fresh) (byCard[it.deckId + ':' + it.card.id] ||= []).push(it);

  const freshPicked = [];
  for (const group of shuffle(Object.values(byCard))) {
    if (freshPicked.length >= NEW_PER_SESSION) break;
    freshPicked.push(...group);
  }

  return shuffle(review).slice(0, SESSION_MAX - freshPicked.length)
    .concat(shuffle(freshPicked))
    .slice(0, SESSION_MAX);
}


// Z čeho se skládají nabídnuté možnosti. Bere se pole podle režimu
// a distraktory v pořadí od nejpodobnějších: nejdřív stejný slovní druh
// ve stejném balíčku, pak zbytek balíčku, teprve nakonec celý korpus.
// Mezi "Videospiel" a "und" by si vybral i ten, kdo se nic nenaučil.
function choicesFor(it) {
  const c = it.card;
  if (isDrill(it.mode)) {
    const d = drillOf(it);
    return shuffle([...new Set([d.answer, ...d.choices])]);
  }
  const field = it.mode === 'recognize' ? 'cs' : (it.mode === 'plural' ? 'plural' : 'de');
  const correct = String(targetFor(it));

  const deck = decks.find(d => d.id === it.deckId);
  const others = deck ? deck.cards.filter(x => x.id !== c.id) : [];
  const all = [];
  for (const d of decks) for (const x of d.cards) if (!(d.id === it.deckId && x.id === c.id)) all.push(x);

  // Dvě karty se stejným zadáním (sie = ona, sie = oni) mají obě pravdu.
  // Nabídnout tu druhou jako „špatnou" by trestalo správnou odpověď.
  const promptField = it.mode === 'recognize' ? 'de' : 'cs';
  const values = list => list
    .filter(x => x[field] && String(x[field]) !== correct)
    .filter(x => it.mode === 'plural' || strip(x[promptField]) !== strip(c[promptField]))
    .filter(x => field !== 'plural' || x[field] !== x.de)   // plurál shodný s jednotným není volba
    .map(x => x[field]);

  const tiers = [
    values(others.filter(x => x.pos === c.pos)),
    values(others),
    values(all.filter(x => x.pos === c.pos)),
    values(all),
  ];

  const picked = [];
  for (const tier of tiers) {
    for (const v of shuffle([...new Set(tier)])) {
      if (picked.length >= 3) break;
      if (!picked.includes(v)) picked.push(v);
    }
    if (picked.length >= 3) break;
  }
  return shuffle([correct, ...picked]);
}


/* ---------- UI ---------- */

const $ = id => document.getElementById(id);
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, ch =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));

// Člen obarvený podle rodu, u dvojího rodu oba (der/das).
const articleHtml = c => c.article
  ? c.article.split('/').map(a => `<span class="${esc(a.trim())}">${esc(a.trim())}</span>`).join('/') + ' '
  : '';

let currentView = 'home';

function show(view) {
  currentView = view;
  for (const v of document.querySelectorAll('.view')) v.classList.add('hidden');
  $('view-' + view).classList.remove('hidden');
  $('btn-home').classList.toggle('hidden', view === 'home');
  window.scrollTo(0, 0);
}

// Kolik toho dítě dostane teď. Ne celý dluh — ten jen odrazuje.
function batchSize(deckIds) {
  const { fresh, review } = dueItems(deckIds);
  return Math.min(SESSION_MAX, fresh.length + review.length);
}

/* ---------- přehled: oblast → skupina → balíček ---------- */

const AREAS = [
  { id: 'vocab',   title: 'Slovní zásoba', unit: 'lekce' },
  { id: 'grammar', title: 'Gramatika',     unit: 'témata' },
  { id: 'other',   title: 'Ostatní',       unit: 'balíčky' },
];

// Kde v přehledu jsem. area = null → úvod; group = null → seznam skupin
// (nebo balíčků, když oblast skupiny nemá).
let nav = { area: null, group: null };

const areaOf = id => AREAS.find(a => a.id === id);
const groupOf = id => groups.find(g => g.id === id);
const decksIn = (areaId, groupId) =>
  decks.filter(d => d.area === areaId && (!groupId || d.group === groupId));
const groupsIn = areaId =>
  groups.filter(g => g.area === areaId && decks.some(d => d.group === g.id));

// Souhrn pro libovolnou skupinu balíčků: kolik toho čeká, kolik sad
// prošel a kolik otázek sedí pevně (přihrádka 4 a výš).
function scopeStatus(list) {
  const ids = list.map(d => d.id);
  const { fresh, review } = dueItems(ids);
  let sets = 0, setsDone = 0, all = 0, known = 0;
  for (const d of list) {
    const l = deckLearned(d);
    sets += l.total; setsDone += l.done;
    for (const c of d.cards) for (const mode of modesFor(c)) {
      all++;
      if (itemState(key(d.id, c.id, mode)).box >= 4) known++;
    }
  }
  return { ids, due: Math.min(SESSION_MAX, fresh.length + review.length),
           sets, setsDone, all, known };
}

function statusLine(st) {
  const parts = [];
  if (st.setsDone) parts.push(`prošel ${st.setsDone}/${st.sets}`);
  if (st.known) parts.push(`sedí ${Math.round(st.known / st.all * 100)} %`);
  return parts.join(' · ');
}

const dueButton = (st, attr) => `<button class="due ${st.due ? '' : 'zero'}" ${attr}
  ${st.due ? '' : 'disabled'} title="${st.due ? 'Nechat se vyzkoušet' : 'Na dnešek hotovo'}">${
  st.due ? 'Zkoušet' : '✓'}</button>`;

function renderHome() {
  nav = { area: null, group: null };
  const { fresh, review } = dueItems(null);
  const waiting = fresh.length + review.length;
  const batch = Math.min(SESSION_MAX, waiting);

  $('bar-title').textContent = 'Slovíčka';
  $('today-count').textContent = batch;
  // Kolik celkem zbývá schválně neukazujeme. Na začátku lekce je to číslo
  // přes tři sta a jediné, co udělá, je, že se do toho nikomu nechce.
  $('today-label').innerHTML = batch === 0
    ? 'na dnešek hotovo'
    : `otázek v téhle dávce${waiting > batch
        ? '<br><span style="font-size:13px">další přijde, až tuhle dáš</span>' : ''}`;
  $('btn-start').disabled = batch === 0;
  $('btn-start').textContent = batch === 0 ? 'Zítra zase něco přijde' : 'Začít';

  $('bar-streak').textContent = state.streak.days > 1 ? `🔥 ${state.streak.days} dní` : '';

  // Pokračovat tam, kde naposled skončil — zkratka přes dvě úrovně.
  const last = decks.find(d => d.id === state.last);
  $('continue').innerHTML = last
    ? `<button class="continue" id="btn-continue">
         <span class="muted">Pokračovat</span>
         <span>${esc(pathOf(last))}</span><span class="chev">›</span></button>`
    : '';
  if (last) $('btn-continue').onclick = () => openDeckLevel(last.id);

  $('area-list').innerHTML = AREAS.map(a => {
    const list = decksIn(a.id);
    if (!list.length) return '';
    const st = scopeStatus(list);
    const count = groupsIn(a.id).length || list.length;
    return `<div class="deck nav-row" data-area="${a.id}">
      <div class="deck-main">
        <div class="deck-name">${esc(a.title)}</div>
        <div class="deck-sub">${count} ${a.unit}${statusLine(st) ? ' · ' + statusLine(st) : ''}</div>
      </div>
      <div class="deck-actions">${dueButton(st, `data-scope="area:${a.id}"`)}<span class="chev">›</span></div>
    </div>`;
  }).join('');

  bindRows($('area-list'));
  renderStats();
}

// „Lekce 2 › Strany 28–31" — kde balíček v přehledu leží.
function pathOf(d) {
  const g = groupOf(d.group);
  return (g ? g.name : areaOf(d.area).title) + ' › ' + d.name;
}

function openArea(areaId) {
  nav = { area: areaId, group: null };
  renderList(); show('list');
}

function openGroup(groupId) {
  nav = { area: groupOf(groupId).area, group: groupId };
  renderList(); show('list');
}

// Rovnou na úroveň, kde balíček leží, a zvýraznit ho.
function openDeckLevel(deckId) {
  const d = decks.find(x => x.id === deckId);
  if (!d) return;
  nav = { area: d.area, group: d.group };
  renderList(); show('list');
}

function renderList() {
  const area = areaOf(nav.area);
  const grp = nav.group ? groupOf(nav.group) : null;
  const subGroups = grp ? [] : groupsIn(nav.area);
  const scope = decksIn(nav.area, nav.group);
  const st = scopeStatus(scope);

  $('bar-title').textContent = grp ? grp.name : area.title;
  $('list-head').innerHTML = `
    <div class="list-title">${esc(grp ? grp.name : area.title)}</div>
    <div class="muted">${esc(grp ? (grp.topic || '') : '')}${grp && grp.topic && statusLine(st) ? ' · ' : ''}${statusLine(st)}</div>
    <button class="primary wide" data-scope="list" ${st.due ? '' : 'disabled'}>${
      st.due ? `Zkoušet ${grp ? (area.id === 'vocab' ? 'celou lekci' : 'celé téma') : 'celou oblast'} · ${st.due}`
             : 'Na dnešek hotovo'}</button>`;
  $('list-head').querySelector('[data-scope="list"]').onclick = () => startSession(st.ids);

  $('list-items').innerHTML = subGroups.length
    ? subGroups.map(g => {
        const gs = scopeStatus(decksIn(nav.area, g.id));
        return `<div class="deck nav-row" data-group="${esc(g.id)}">
          <div class="deck-main">
            <div class="deck-name">${esc(g.name)}</div>
            <div class="deck-sub">${esc(g.topic || '')}${statusLine(gs) ? ' · ' + statusLine(gs) : ''}</div>
          </div>
          <div class="deck-actions">${dueButton(gs, `data-scope="group:${esc(g.id)}"`)}<span class="chev">›</span></div>
        </div>`;
      }).join('')
    : scope.map(deckRow).join('');
  bindRows($('list-items'));
}

// Jeden posluchač na všechny řádky a tlačítka v seznamu.
function bindRows(root) {
  for (const b of root.querySelectorAll('.due[data-deck]')) b.onclick = e => { e.stopPropagation(); startSession([b.dataset.deck]); };
  for (const b of root.querySelectorAll('.learnbtn[data-browse]')) b.onclick = e => { e.stopPropagation(); startSets(b.dataset.browse); };
  for (const b of root.querySelectorAll('.due[data-scope]')) b.onclick = e => {
    e.stopPropagation();
    const [kind, id] = b.dataset.scope.split(':');
    startSession(scopeStatus(kind === 'area' ? decksIn(id) : decksIn(groupOf(id).area, id)).ids);
  };
  for (const r of root.querySelectorAll('.nav-row[data-area]')) r.onclick = () => openArea(r.dataset.area);
  for (const r of root.querySelectorAll('.nav-row[data-group]')) r.onclick = () => openGroup(r.dataset.group);
}

// O úroveň výš: skupina → oblast → úvod. Oblast bez skupin jde rovnou na úvod.
function navUp() {
  if (nav.group && groupsIn(nav.area).length) { nav.group = null; renderList(); show('list'); return; }
  renderHome(); show('home');
}

// Zpátky do přehledu tam, odkud se šlo zkoušet nebo učit.
function backToList() {
  if (nav.area) { renderList(); show('list'); }
  else { renderHome(); show('home'); }
}

function deckRow(d) {
    const st = scopeStatus([d]);
    const learned = deckLearned(d);
    return `<div class="deck${d.id === state.last ? ' last' : ''}">
      <div class="deck-main">
        <div class="deck-name">${esc(d.name)}</div>
        <div class="deck-sub">${esc(d.topic || (d.cards.length + ' karet'))}${
          learned.done ? ` · prošel ${learned.done}/${learned.total}` : ''}</div>
      </div>
      <div class="deck-actions">
        <button class="learnbtn" data-browse="${esc(d.id)}" title="Projít si">Projít</button>
        ${dueButton(st, `data-deck="${esc(d.id)}"`)}
      </div>
    </div>`;
}

function renderStats() {
  const boxes = [0, 0, 0, 0, 0];
  let known = 0, all = 0;
  for (const d of decks) for (const c of d.cards) for (const mode of modesFor(c)) {
    all++;
    const b = itemState(key(d.id, c.id, mode)).box;
    if (b > 0) { boxes[b - 1]++; if (b >= 4) known++; }
  }
  const started = boxes.reduce((a, b) => a + b, 0);
  if (!started) {
    $('stats').innerHTML =
      `<div class="muted">Zatím jsi nezačal. Až projdeš první dávku, uvidíš tady,
       kolik slov ti kde sedí.</div>`;
    return;
  }
  const max = Math.max(1, ...boxes);
  $('stats').innerHTML =
    `<div class="boxrow">${boxes.map((n, i) =>
      `<div class="boxcol"><div class="boxbar" style="height:${Math.round(n / max * 72)}px"></div><small>${i + 1}</small></div>`
    ).join('')}</div>
     <div class="muted" style="font-size:13px;margin-bottom:6px">
       Přihrádky zleva doprava. Čím dál vpravo, tím déle už to umíš.</div>
     <div class="statline"><span>Rozpracováno</span><span>${started} / ${all}</span></div>
     <div class="statline"><span>Sedí pevně</span><span>${known}</span></div>`;
}

/* ---------- sezení ---------- */

function remember(deckId) {
  if (state.last === deckId) return;
  state.last = deckId;
  save();
}

function startSession(deckIds) {
  const queue = buildQueue(deckIds);
  if (!queue.length) return;
  if (deckIds && deckIds.length === 1) remember(deckIds[0]);
  session = { queue, pos: 0, right: 0, mistakes: [], answered: false, picked: null };
  show('drill');
  renderCard();
}

function renderCard() {
  const it = session.queue[session.pos];
  const c = it.card;
  const kind = inputKind(it.mode, it);

  $('progress-fill').style.width = (session.pos / session.queue.length * 100) + '%';
  $('bar-title').textContent = `${session.pos + 1} / ${session.queue.length}`;
  $('mode-label').textContent = isDrill(it.mode)
    ? drillOf(it).label
    : MODES[it.mode].label[kind === 'text' ? 'text' : 'choice'];
  $('verdict').classList.add('hidden');
  $('hint').classList.remove('plural-line');
  $('prompt').classList.remove('long');
  $('btn-check').classList.toggle('hidden', kind !== 'text' && kind !== 'order');
  $('btn-check').disabled = false;
  $('btn-override').classList.add('hidden');
  session.answered = false;
  session.picked = null;

  for (const el of ['answer-text', 'answer-choice', 'answer-article', 'answer-order']) $(el).classList.add('hidden');
  for (const b of document.querySelectorAll('.art')) b.classList.remove('sel', 'right', 'wrong');

  if (isDrill(it.mode)) {
    const d = drillOf(it);
    $('prompt').textContent = d.prompt;
    $('prompt').classList.toggle('long', d.prompt.length > 24);
    $('hint').textContent = d.hint || '';
    kind === 'order' ? openOrder(d) : kind === 'text' ? openText('jen tvar slovesa') : openChoice(it);
  } else if (it.mode === 'recall') {
    $('prompt').textContent = c.cs;
    // Nápovědu ukazuj jen u psaní. U výběru by zúžila možnosti na jednu.
    $('hint').textContent = kind === 'text' && c.en ? `anglicky: ${c.en}`
      : (c.pos === 'verb' ? 'sloveso' : (c.pos === 'phrase' ? 'celá věta' : ''));
    kind === 'text' ? openText('německy') : openChoice(it);
  } else if (it.mode === 'recognize') {
    // Člen a plurál jsou součást slova, učí se s ním. Skrývají se jen tehdy,
    // když se na ně ptá samostatná otázka (QUIZ_MODES) — ta by jinak měla
    // odpověď napsanou o pár karet dřív.
    $('prompt').innerHTML = (QUIZ_MODES.includes('article') ? '' : articleHtml(c)) + esc(c.de);
    $('hint').textContent = QUIZ_MODES.includes('plural') ? '' : pluralLabel(c);
    $('hint').classList.toggle('plural-line', !!$('hint').textContent);
    openChoice(it);
  } else if (it.mode === 'article') {
    $('prompt').textContent = c.de;
    $('hint').textContent = `česky: ${c.cs}`;
    $('answer-article').classList.remove('hidden');
    for (const b of document.querySelectorAll('.art')) {
      b.classList.remove('sel');
      b.onclick = () => {
        if (session.answered) return;
        for (const x of document.querySelectorAll('.art')) x.classList.remove('sel');
        b.classList.add('sel');
        session.picked = b.dataset.a;
        onCheck();
      };
    }
  } else if (it.mode === 'plural') {
    $('prompt').textContent = c.de;
    $('hint').textContent = kind === 'text' ? 'napiš tvar pro množné číslo' : 'vyber tvar pro množné číslo';
    kind === 'text' ? openText('množné číslo') : openChoice(it);
  }
}

// Ťuknutí na slovo ho přesune do věty, ťuknutí ve větě ho vrátí zpátky.
// Zkontrolovat jde, až jsou použitá všechna slova.
function openOrder(d) {
  session.built = [];
  session.orderWhat = d.end === '.' ? 'větu' : 'otázku';
  session.pool = orderTiles(d).map((w, i) => ({ w, i }));
  $('answer-order').classList.remove('hidden');
  renderOrder();
}

function renderOrder() {
  const tile = (t, where) => `<button class="tile" data-where="${where}" data-i="${t.i}">${esc(t.w)}</button>`;
  $('order-built').innerHTML = session.built.length
    ? session.built.map(t => tile(t, 'built')).join('')
    : `<span class="muted">sem skládej ${session.orderWhat}</span>`;
  $('order-pool').innerHTML = session.pool.map(t => tile(t, 'pool')).join('');
  $('btn-check').disabled = session.pool.length > 0;
  for (const b of document.querySelectorAll('#answer-order .tile')) {
    b.onclick = () => {
      if (session.answered) return;
      const from = b.dataset.where === 'pool' ? session.pool : session.built;
      const to = from === session.pool ? session.built : session.pool;
      const k = from.findIndex(t => t.i === +b.dataset.i);
      to.push(...from.splice(k, 1));
      renderOrder();
    };
  }
}

function openText(placeholder) {
  const inp = $('input');
  $('answer-text').classList.remove('hidden');
  inp.value = '';
  inp.placeholder = placeholder;
  inp.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); onCheck(); } };
  setTimeout(() => inp.focus(), 40);
}

// Česká klávesnice přehlásky schovává pod dlouhý stisk. Tlačítko vloží znak
// na místo kurzoru a pole o kurzor nepřijde (jinak by se zavřela klávesnice).
for (const b of document.querySelectorAll('.umlaut')) {
  b.onpointerdown = e => e.preventDefault();
  b.onmousedown = e => e.preventDefault();
  b.onclick = () => {
    if (session.answered) return;
    const inp = $('input');
    inp.setRangeText(b.textContent, inp.selectionStart, inp.selectionEnd, 'end');
    inp.focus();
  };
}

function openChoice(it) {
  const opts = choicesFor(it);
  const box = $('answer-choice');
  box.classList.remove('hidden');
  box.innerHTML = opts.map(o => `<button class="choice">${esc(o)}</button>`).join('');
  for (const b of box.querySelectorAll('.choice')) {
    b.onclick = () => {
      if (session.answered) return;
      for (const x of box.querySelectorAll('.choice')) x.classList.remove('sel');
      b.classList.add('sel');
      session.picked = b.textContent;
      onCheck();
    };
  }
}

/* ---------- učení: procházení balíčku ---------- */

// Tady se nic nehodnotí a nic se nezapisuje do krabiček. Je to listování
// slovíčky, ne zkoušení — proto vlastní obrazovka a zelená místo modré.
let browse = null;
let sets = null;

// Krok 1: seznam sad. Odsud je vidět, co má za sebou a kde skončil.
function startSets(deckId) {
  const deck = decks.find(d => d.id === deckId);
  if (!deck || !deck.cards.length) return;
  remember(deckId);
  browse = null;
  sets = { deck };
  show('sets');
  renderSets();
}

function renderSets() {
  const deck = sets.deck;
  const list = setsFor(deck);
  const learned = deckLearned(deck);

  $('bar-title').textContent = deck.name;
  $('sets-topic').textContent = deck.topic || deck.name;
  $('sets-summary').textContent = learned.done === learned.total
    ? `Prošel jsi všechny sady — ${deck.cards.length} karet.`
    : `${learned.done} z ${learned.total} sad hotových · ${deck.cards.length} karet celkem`;

  $('set-list').innerHTML = list.map(s => {
    const st = setStatus(deck.id, s);
    const state = st.done ? 'done' : (st.seen ? 'part' : 'fresh');
    const label = st.done ? '✓' : (st.seen ? `${st.seen}/${st.total}` : 'projít');
    return `<div class="setrow ${state}" data-set="${s.index}">
      <div class="setrow-main">
        <div class="set-name">${esc(deck.unit || 'Slova')} ${s.from + 1}–${s.to}</div>
        <div class="set-sub">${esc(s.cards[0].de)} … ${esc(s.cards[s.cards.length - 1].de)}</div>
        <div class="setbar"><div class="setbar-fill" style="width:${st.seen / st.total * 100}%"></div></div>
      </div>
      <span class="set-mark">${label}</span>
    </div>`;
  }).join('');

  for (const row of $('set-list').querySelectorAll('.setrow[data-set]')) {
    row.onclick = () => startBrowse(deck.id, +row.dataset.set);
  }
}

// Krok 2: samotné listování slovy v jedné sadě.
function startBrowse(deckId, setIndex) {
  const deck = decks.find(d => d.id === deckId);
  if (!deck) return;
  const set = setsFor(deck)[setIndex];
  if (!set) return;

  // Vrátit ho tam, kde skončil — ne na začátek sady, kterou má z půlky za sebou.
  const firstNew = set.cards.findIndex(c => !hasSeen(deck.id, c.id));
  browse = { deck, set, pos: firstNew < 0 ? 0 : firstNew };
  show('browse');
  renderBrowse();
}

function renderBrowse() {
  const c = browse.set.cards[browse.pos];
  const total = browse.set.cards.length;

  markSeen(browse.deck.id, c.id);

  $('browse-fill').style.width = ((browse.pos + 1) / total * 100) + '%';
  $('bar-title').textContent = `${browse.deck.unit || 'Slova'} ${browse.set.from + 1}–${browse.set.to}`;
  $('b-count').textContent = `${browse.pos + 1} / ${total}`;

  // V učícím režimu se člen ukazuje — o to tady jde.
  $('b-word').innerHTML = articleHtml(c) + esc(c.de);
  $('b-word').classList.toggle('long', c.de.length > 24);
  $('b-plural').textContent = pluralLabel(c);

  const extra = [];
  if (c.note) extra.push(c.note);
  if (c.form3) extra.push(`on: ${c.form3}`);
  if (c.en) extra.push(`anglicky: ${c.en}`);
  $('b-extra').textContent = extra.join(' · ');

  $('b-cs').textContent = c.cs;
  $('b-example').innerHTML = c.table
    ? `<table class="conj">${c.table.map(([p, f]) =>
        `<tr><td>${esc(p)}</td><td>${esc(f)}</td></tr>`).join('')}</table>`
    : c.example_de ? `${esc(c.example_de)}<br>${esc(c.example_cs || '')}` : '';

  $('b-prev').disabled = browse.pos === 0;
  $('b-next').textContent = browse.pos === total - 1 ? 'hotovo' : 'další ›';
}

function browseMove(step) {
  if (!browse) return;
  const next = browse.pos + step;
  if (next < 0) return;
  if (next >= browse.set.cards.length) { leaveBrowse(); return; }
  browse.pos = next;
  renderBrowse();
}

// Z procházení zpátky na seznam sad, ne rovnou domů — ať je vidět, že sada
// přibyla k hotovým, a ať jde hned pokračovat další.
function leaveBrowse() {
  const deckId = browse.deck.id;
  browse = null;
  startSets(deckId);
}

// Ze sad zpátky do přehledu na úroveň, odkud přišel — ne až na úvod.
function leaveSets() {
  sets = null;
  backToList();
}

/* ---------- vyhodnocení ---------- */

function onCheck() {
  if (session.answered) return;
  const it = session.queue[session.pos];
  const kind = inputKind(it.mode, it);
  const given = kind === 'text' ? $('input').value
    : kind === 'order' ? orderSentence(session.built.map(t => t.w), drillOf(it).end)
    : session.picked;

  if (given == null || String(given).trim() === '') {
    if (kind === 'text') $('input').focus();
    return;                                   // ještě nic nevybral
  }

  // U výběru je odpověď jedna z nabídnutých, takže stačí rovnost. U psaní
  // rozhoduje judge, který uzná i člen navíc, zápis bez přehlásky a překlep.
  const verdict = kind === 'choice'
    // Přesně, i s velikostí písmen: u vykání se vybírá mezi „Sie" a „sie".
    ? (String(given) === String(targetFor(it)) ? 'ok' : 'no')
    : kind === 'order' ? orderVerdict(drillOf(it), session.built.map(t => t.w))
    : isDrill(it.mode) ? textVerdict(drillOf(it), given)
    : judge(given, acceptedFor(it));

  const correct = verdict === 'ok' || verdict === 'umlaut';
  session.answered = true;
  finish(it, given, verdict, correct);
}

function finish(it, given, verdict, correct) {
  const c = it.card;
  grade(it.k, correct);
  if (correct) session.right++;
  else session.mistakes.push({ card: c, mode: it.mode, given: String(given) });

  const head = $('verdict-head');
  head.className = correct ? (verdict === 'umlaut' ? 'near' : 'ok') : (verdict === 'near' ? 'near' : 'bad');
  head.textContent =
    verdict === 'ok'     ? 'Správně' :
    verdict === 'umlaut' ? 'Uznáno — ale pozor na přehlásku' :
    verdict === 'near'   ? `Těsně vedle — napsal jsi „${given}"` :
                           'Vedle';

  const art = articleHtml(c);
  const d = isDrill(it.mode) ? drillOf(it) : null;
  $('verdict-correct').innerHTML =
    // Zadání je hned nad tím; u otázky bez mezery stačí ukázat odpověď.
    d ? esc(d.prompt.includes('___') ? drillFull(d) : d.answer)
    : it.mode === 'recognize'
      ? esc(c.cs)
      : art + esc(c.de) + (c.plural ? ` <span class="plural">/ die ${esc(c.plural)}</span>` : '')
        + (c.form3 ? ` <span class="plural">· ${esc(c.form3)}</span>` : '');

  $('verdict-example').innerHTML = d
    ? esc(d.explain || '')
    : c.example_de ? `${esc(c.example_de)}<br>${esc(c.example_cs || '')}` : '';

  // "Těsně vedle" u psaní bývá překlep, ne neznalost — ať si to může uznat.
  const canOverride = !correct && verdict === 'near';
  $('btn-override').classList.toggle('hidden', !canOverride);

  // Barva rodu na vybraném tlačítku je mnemotechnika, ne odpověď na to,
  // jestli se trefil. Bez tohohle vypadá špatná volba stejně hezky jako dobrá.
  if (it.mode === 'article') {
    const right = String(c.article).split('/').map(s => s.trim());
    for (const b of document.querySelectorAll('.art')) {
      if (right.includes(b.dataset.a)) b.classList.add('right');
      else if (b.classList.contains('sel')) b.classList.add('wrong');
    }
  }

  $('btn-check').classList.add('hidden');
  $('verdict').classList.remove('hidden');
  setTimeout(() => $('btn-next').focus(), 60);
}

function onOverride() {
  const it = session.queue[session.pos];
  grade(it.k, true);
  session.right++;
  session.mistakes = session.mistakes.filter(m => !(m.card.id === it.card.id && m.mode === it.mode));
  $('verdict-head').className = 'ok';
  $('verdict-head').textContent = 'Uznáno';
  $('btn-override').classList.add('hidden');
}

function onNext() {
  session.pos++;
  if (session.pos >= session.queue.length) return endSession();
  renderCard();
}

function endSession() {
  const t = today();
  if (state.streak.last !== t) {
    state.streak.days = state.streak.last === addDays(-1) ? state.streak.days + 1 : 1;
    state.streak.last = t;
    save();
  }

  $('done-score').textContent = session.right;
  $('done-total').textContent = session.queue.length;
  const pct = session.right / session.queue.length;
  $('done-note').textContent =
    pct === 1    ? 'Všechno správně. Zítra to zopakujeme jen zlehka.' :
    pct >= 0.8   ? 'Dobré. Co ti uteklo, přijde znovu zítra.' :
    pct >= 0.5   ? 'Půlka sedí. Chyby se vrátí dřív než zbytek.' :
                   'Tahle lekce je zatím čerstvá. Zkus ji ještě dnes podruhé.';

  $('done-mistakes').innerHTML = session.mistakes.length
    ? '<h2>Co se nepovedlo</h2>' + session.mistakes.map(m => {
        const c = m.card;
        if (isDrill(m.mode)) {
          const d = c.drills.find(x => 'd:' + x.id === m.mode);
          return `<div class="m"><b>${esc(drillFull(d))}</b>
                  <span>· ${d.kind === 'text' ? 'napsal' : 'vybral'} jsi „${esc(m.given)}"</span></div>`;
        }
        return `<div class="m"><b>${esc(c.article ? c.article + ' ' : '')}${esc(c.de)}</b>${
                  c.plural ? ` <span>/ die ${esc(c.plural)}</span>` : ''}
                — ${esc(c.cs)} <span>· napsal jsi „${esc(m.given)}"</span></div>`;
      }).join('')
    : '';

  $('bar-title').textContent = 'Hotovo';
  show('done');
}

/* ---------- start ---------- */

$('btn-start').onclick   = () => startSession(null);
$('btn-check').onclick   = onCheck;
$('btn-next').onclick    = onNext;
$('btn-override').onclick = onOverride;
$('btn-again').onclick   = () => { session = null; backToList(); };
$('b-prev').onclick      = () => browseMove(-1);
$('b-next').onclick      = () => browseMove(1);

document.addEventListener('keydown', e => {
  if (!browse) return;
  if (e.key === 'ArrowRight') browseMove(1);
  if (e.key === 'ArrowLeft') browseMove(-1);
});

// Na telefonu se slovíčky listuje prstem, ne mířením na tlačítka.
let swipeX = null;
$('browse-card').addEventListener('touchstart', e => { swipeX = e.changedTouches[0].clientX; }, { passive: true });
$('browse-card').addEventListener('touchend', e => {
  if (swipeX === null) return;
  const dx = e.changedTouches[0].clientX - swipeX;
  swipeX = null;
  if (Math.abs(dx) > 60) browseMove(dx < 0 ? 1 : -1);
}, { passive: true });
// Tlačítko zpět jde vždy o úroveň výš:
// karta → sady → seznam balíčků → seznam skupin → úvod.
$('btn-home').onclick    = () => {
  if (browse) { leaveBrowse(); return; }
  if (sets) { leaveSets(); return; }
  if (currentView === 'drill' || currentView === 'done') {
    if (currentView === 'drill' && session && session.pos < session.queue.length
        && !confirm('Opustit procvičování? Co jsi stihl, se uloží.')) return;
    session = null;
    backToList();
    return;
  }
  if (currentView === 'list') { navUp(); return; }
  renderHome(); show('home');
};
// Dokud se zkouší jen němčina → čeština, je psaní bezpředmětné — ta otázka
// je výběr z možností vždycky. Přepínač, který nic nedělá, jen mate.
const typingUseful = QUIZ_MODES.some(m => m === 'recall' || m === 'plural');
$('opt-typing').closest('.panel').previousElementSibling.hidden = !typingUseful;
$('opt-typing').closest('.panel').hidden = !typingUseful;
$('opt-typing').checked = state.settings.typing;
$('opt-typing').onchange = e => {
  state.settings.typing = e.target.checked;
  save();
};

$('btn-reset').onclick = () => {
  if (!confirm('Opravdu smazat celý postup? Smaže se i to, co máš projité. Slovíčka zůstanou.')) return;
  state = { progress: {}, streak: { last: null, days: 0 }, settings: state.settings, seen: {} };
  save(); renderHome();
};

loadDecks()
  .then(() => { migrateMoved(); renderHome(); show('home'); })
  .catch(err => {
    $('view-home').innerHTML =
      `<div class="panel"><b>Slovíčka se nenačetla.</b>
       <div class="muted" style="margin-top:8px">${esc(err.message)}</div>
       <div class="muted" style="margin-top:8px">Stránka musí běžet přes http, ne otevřená ze souboru.</div></div>`;
  });

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}
