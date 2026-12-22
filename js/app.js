"use strict";
const KEY = "flLiveTracker_v1";
const SYNC_KEY = "flLiveTracker_sync_v1";

// A setup code arrives after the # of a link. It is taken off the address before anything else runs,
// so it is never left in the address bar or the history, and is held in memory only.
const SETUP_PREFIX = "tt-setup=";
function takeSetupHash(){
  const hash = location.hash.slice(1);
  if(hash.indexOf(SETUP_PREFIX) !== 0) return "";
  try{ history.replaceState(null, "", location.pathname + location.search); }catch(e){}
  return hash;
}
const SETUP_HASH = takeSetupHash();

// There is deliberately no default program baked into the app. A fresh install
// starts blank (see load()) and the Program tab is built from scratch or from a
// shared session; the real plan lives in the synced store, not in
// here. A hardcoded copy only ever went stale - it drifted months behind the
// live program, and because saveProgram() stamps a fresh updatedAt and pushes,
// "reset to default" would have propagated that stale copy to both phones.

const clone = o => JSON.parse(JSON.stringify(o));
let state = load();
let activeTab = "home";
let curSession = progOf().order[0];
// The session each person last had open, so a switch to someone on a different program lands on theirs.
const sessionOf = {};
let curDate = localDateStr();
let justSavedId = null;
// Per person+session drafts of the in-progress log form, so switching person
// (or session) mid-entry doesn't wipe unsaved sets. Lets both people log from
// one phone. Persisted (see loadDrafts) so a mid-workout reload keeps them.
let formDrafts = {};
// Per person+session workout timers (same keying as formDrafts), persisted
// alongside the drafts. Elapsed time is wall-clock, so a timer left running
// keeps counting across a reload exactly as it does across a backgrounded app.
let sessionTimers = {};
// Exercises added to today's log only (gym busy, something hurts, swapped a
// movement) - same person+session keying, and deliberately not written into
// the program: the program is the plan, this is what actually happened.
// Cleared when the session is saved; the save summary offers to promote one.
let formExtras = {};
let restStarts = {};
// When each exercise's first and last set were ticked, per person+session: {name: [first, last]} in ms.
let exTicks = {};
let timerInterval = null;

function load(){
  try{
    const s = JSON.parse(localStorage.getItem(KEY));
    if(s && ((s.program && s.program.sessions) || (s.programs && typeof s.programs==="object"))){
      fillStateDefaults(s);
      migratePrograms(s);
      migrateMachineNotes(s);
      seedBodyweights(s);
      migrateWarmupPct(s);
      return s;
    }
  }catch(e){}
  // Genuinely blank install: no accounts, no program - see renderCreateAccount().
  return { people:["",""], weights:["",""], goals:["",""], colors:["",""], coaching:{}, suggestions:[], programChanges:[], limiters:{}, meals:[], nutritionTargets:{}, bodyProfile:{}, dayMarks:{}, measurements:[], bodyweights:[], hrZones:{}, racePredictions:{}, machineSettings:{}, progression:{}, features:{}, coachQuestions:{}, activePerson:0, programs:{}, programIds:{}, logs:[], deletedLogs:[], deletedBodyweights:[], deletedMeals:[] };
}
function fillStateDefaults(s){
  if(!Array.isArray(s.weights)) s.weights=["",""];
  if(!Array.isArray(s.goals)) s.goals=["",""];
  // Existing installs get the exact colours they already look like today
  // (navy and purple) - no visual change from adding this feature.
  if(!Array.isArray(s.colors)) s.colors=["navy","purple"];
  if(!s.coaching || typeof s.coaching!=="object") s.coaching={};
  // coachingLog is deliberately not carried. It was 60% of the
  // synced store and only the coach ever read it; it lives in its own file now.
  // Dropped from any state that still has it, so the next push shrinks the store.
  delete s.coachingLog;
  // Garmin heart-rate zones, keyed by person name like `coaching`. Written by
  // mcp-garmin (`--hrzones`), read-only in the app.
  if(!s.hrZones || typeof s.hrZones!=="object") s.hrZones={};
  // Garmin's own race-time predictions, keyed by person. Input for the coach's
  // 5k estimate (and the unreviewed fallback on Home), never edited in the app.
  if(!s.racePredictions || typeof s.racePredictions!=="object") s.racePredictions={};
  if(!Array.isArray(s.suggestions)) s.suggestions=[];
  // Program changes the coach has proposed, waiting on a tick in the Program
  // tab. The app applies them itself - that is the point of them. See
  // applyProgramChange.
  if(!Array.isArray(s.programChanges)) s.programChanges=[];
  // The programs: id -> {id, members, version, updatedAt, order, sessions, ...}, and which one each
  // person trains: person -> {id, updatedAt}. See migratePrograms and progOf.
  if(!s.programs || typeof s.programs!=="object") s.programs={};
  if(!s.programIds || typeof s.programIds!=="object") s.programIds={};
  // Ids of sessions deleted here, so a sync can't bring them back. See tombstoneLog.
  if(!Array.isArray(s.deletedLogs)) s.deletedLogs=[];
  // Same for weigh-ins, keyed person+date. See tombstoneBodyweight.
  if(!Array.isArray(s.deletedBodyweights)) s.deletedBodyweights=[];
  if(!Array.isArray(s.deletedMeals)) s.deletedMeals=[];
  // What each person says is holding a session back, keyed person -> session
  // name. Written by the coach when they tell it (mcp-coach write_limiter),
  // read-only in the app.
  if(!s.limiters || typeof s.limiters!=="object") s.limiters={};
  // Overnight numbers from Garmin, person -> date -> {sleep, hrv_ms, resting_hr,
  // readiness, …}. Written by mcp-garmin (`--wellness`), read-only here. Only
  // nights the watch was actually worn are ever stored, so this is empty for both
  // of them today and the card that reads it renders nothing until it isn't.
  if(!s.wellness || typeof s.wellness!=="object") s.wellness={};
  if(!Array.isArray(s.meals)) s.meals=[];
  // Daily food targets: person -> {kcal, protein, updatedAt, ...}, set weekly by the Home Hub or in the gear menu.
  if(!s.nutritionTargets || typeof s.nutritionTargets!=="object") s.nutritionTargets={};
  ["bodyProfile","dayMarks"].forEach(function(k){ if(!s[k] || typeof s[k]!=="object") s[k]={}; });
  if(!Array.isArray(s.measurements)) s.measurements=[];
  // Machine settings (the wrench), each person's own: person ->
  // exercise NAME -> {text, updatedAt}. By name, so one machine in two sessions
  // is one entry. They used to be one shared `notes` on the program exercise.
  if(!s.machineSettings || typeof s.machineSettings!=="object") s.machineSettings={};
  // Progression switches, each person's own: person -> {on:{value, updatedAt},
  // ex:{exercise NAME:{off, updatedAt}}}. Absent means on.
  if(!s.progression || typeof s.progression!=="object") s.progression={};
  // Which parts of the app each person uses: person -> {food|body|garmin:{on, updatedAt}}.
  // Absent means on. Hiding is all a switch does - nothing it hides is deleted.
  if(!s.features || typeof s.features!=="object") s.features={};
  // Questions the coach asks each person: person -> [{id, question, why, priority, decision,
  // askedAt, nextFollowUp, reminders, answer, answeredAt, status, updatedAt}]. The coach adds
  // and closes them (mcp-coach), the person answers on Home. See mergeCoachQuestions.
  if(!s.coachQuestions || typeof s.coachQuestions!=="object") s.coachQuestions={};
}
function migrateMachineNotes(s){
  // Migrate the old shared notes - but only on an install WITHOUT cloud sync. A
  // synced phone takes its settings from the store, where they were migrated
  // with the coaching prose sorted out (a one-off script, now in the private repo);
  // copying this phone's local prose first would push it straight back up.
  var hasSync=false;
  try{ var sc=JSON.parse(localStorage.getItem(SYNC_KEY)||"{}"); hasSync=!!(sc.repo&&sc.token); }catch(e){}
  if(!hasSync) eachProgramSession(s, function(sess){
    (sess.exercises||[]).forEach(function(ex){
      if(ex.notes) (s.people||[]).forEach(function(pn){
        if(!pn) return;
        var by=s.machineSettings[pn]||(s.machineSettings[pn]={});
        if(!by[ex.name]) by[ex.name]={text:String(ex.notes), updatedAt:0};
      });
      delete ex.notes;
    });
  });
}
function seedBodyweights(s){
  if(!Array.isArray(s.bodyweights)){
    // Migrate: seed history from each person's current single weight.
    s.bodyweights=[];
    var today=new Date().toISOString().slice(0,10);
    s.weights.forEach(function(w,i){
      var kg=parseFloat(w);
      if(!isNaN(kg)) s.bodyweights.push({person:s.people[i], date:today, kg:kg});
    });
  }
}
function migrateWarmupPct(s){
  // Migrate: the default warm-ups were fixed kg, so everyone saw
  // the same numbers. Percentages resolve against each person's own last top
  // set, so convert - but only where the text still matches the old default,
  // leaving anything edited in Edit Program alone.
  if(!s.warmupPct){
    var WU={ "70x10, then 110x5":"50%x10, then 75%x5",
             "light x8":"50%x8",
             "empty x10, then ~60% x5":"empty x10, then 60%x5",
             "10x10, then 14x5":"50%x10, then 75%x5" };
    eachProgramSession(s, function(sess){
      (sess.exercises||[]).forEach(function(ex){
        var repl=WU[(ex.warmup||"").trim()];
        if(repl) ex.warmup=repl;
      });
    });
    s.warmupPct=true;
  }
}
function save(){ clearCaches(); localStorage.setItem(KEY, JSON.stringify(state)); }
// ---- Programs ----------------------------------------------------------
// state.programs[id] = {id, name?, members:[person names], version, updatedAt, updatedBy, order,
// sessions}, and state.programIds[person] = {id, updatedAt} says which one a person trains.
// The first two people share one; anyone else gets their own. progOf(person) is the only way to
// reach a person's program - with no argument it is the active person's.
// Every program edit bumps `version` and stamps `updatedAt` and pushes straight away; a sync
// adopts the store's copy of a program only when it is newer (see mergePrograms), so an edit
// made on one phone is never replaced by an older one from the other. Devices with no sync
// configured are untouched by all of this - autoSync no-ops without a repo+token.
function programSlug(members){ return "p-"+(members.map(slugify).join("-")||"main"); }
function eachProgramSession(s, fn){
  Object.keys(s.programs||{}).forEach(function(id){
    var ss=s.programs[id].sessions||{};
    Object.keys(ss).forEach(function(k){ fn(ss[k], k, s.programs[id]); });
  });
}
// An old single program, wrapped as a program shared by `members`. The id comes from the
// members, so every phone that wraps the same old program makes the same one.
function wrapProgram(old, members){
  return Object.assign({}, clone(old), {id:programSlug(members), members:members.slice(), version:+old.version||1});
}
function migratePrograms(s){
  var named=(s.people||[]).filter(Boolean);
  if(s.program && s.program.sessions && !Object.keys(s.programs).length){
    var w=wrapProgram(s.program, named);
    s.programs[w.id]=w;
  }
  delete s.program;
  named.forEach(function(pn){
    if(s.programIds[pn] && s.programs[s.programIds[pn].id]) return;
    var ids=Object.keys(s.programs).filter(function(id){ return s.programs[id].members.indexOf(pn)>=0; });
    if(ids.length) s.programIds[pn]={id:ids[0], updatedAt:0};
  });
}
// A program made on this phone gets a random tail, so two phones starting fresh never share an id.
function uniqueProgramId(base){
  var id;
  do id=base+"-"+Math.random().toString(36).slice(2,6); while(state.programs[id]);
  return id;
}
function progOf(person){
  if(person===undefined) person=state.people[state.activePerson];
  var ref=state.programIds[person];
  if(ref && state.programs[ref.id]) return state.programs[ref.id];
  return !person || state.people.indexOf(person)>=0 ? claimProgram(person) : NO_PROGRAM;
}
// What a name with no account here (old logs of a removed account) reads: no sessions, never saved.
const NO_PROGRAM=Object.freeze({id:"", members:Object.freeze([]), version:0, order:Object.freeze([]), sessions:Object.freeze({})});
// A person with no program yet: the one that lists them, else one nobody has claimed, else a
// new empty one. No person at all (a blank install) reads whichever program comes first.
function claimProgram(person){
  var all=Object.keys(state.programs).map(function(id){ return state.programs[id]; });
  var p = person ? all.filter(function(x){ return x.members.indexOf(person)>=0; })[0] : all[0];
  if(!p && person) p=all.filter(function(x){ return !x.members.length; })[0];
  if(!p){
    var members=person ? [person] : [], id=uniqueProgramId(programSlug(members));
    p=state.programs[id]={id:id, members:members, version:1, updatedAt:"", order:[], sessions:{}};
  } else if(person && p.members.indexOf(person)<0) p.members.push(person);
  if(person) state.programIds[person]={id:p.id, updatedAt:0};
  return p;
}
// A renamed account keeps its program: the new name takes its place in the member lists.
function renameInPrograms(from, to){
  Object.keys(state.programs).forEach(function(id){
    var m=state.programs[id].members, at=m.indexOf(from);
    if(at>=0) m[at]=to;
  });
  if(state.programIds[from]){ state.programIds[to]={id:state.programIds[from].id, updatedAt:Date.now()}; delete state.programIds[from]; }
}
function saveProgram(prog){
  prog=prog||progOf();
  prog.version=(+prog.version||0)+1;
  prog.updatedAt=new Date().toISOString();
  prog.updatedBy=state.people[state.activePerson]||"";
  save();
  autoSync();
}

// ---- Bodyweight & assisted movements ----
// A pull-up's real load isn't the number you type: it's your own bodyweight,
// plus anything hung off a belt or minus however much the machine is helping.
// Without this, everything downstream (volume, PRs, e1RM, the 🥇 medal) reads a
// bigger typed number as better - exactly backwards for assistance - and a
// bodyweight-only movement scores zero volume and never tracks a best.
//   ex.load  = "bw"     -> bodyweight + what you type
//            = "assist" -> bodyweight - what you type
//            (absent)   -> normal, the typed number IS the load
//   ex.bwPct = the share of bodyweight the movement actually lifts (pull-up
//              100, press-up ~65), so volume stays believable.
// Name -> program exercise, so a set logged before the flag existed still gets
// scored by how that exercise is defined today. Rebuilt whenever state is saved.
// The same name can be set up two different ways in two sessions - a
// "Back extension" can be a bodyweight movement on an upper day and a loaded one
// on a leg day. Taking the first match would then score an unstamped set by
// the wrong definition, so a name whose definitions disagree resolves to
// nothing and the set is read as the plain number typed. Stamped entries are
// unaffected - they carry their own load type.
let progExIndex={};
// Derived data, built on first use and dropped whenever the state it reads changes.
let bwIndex={}, personIndex={}, progIndex={};
function clearCaches(){ progExIndex={}; bwIndex={}; personIndex={}; progIndex={}; }
function programExerciseByName(name, person){
  const prog=progOf(person), sessions=prog.sessions||{};
  let index=progExIndex[prog.id];
  if(!index){
    index=progExIndex[prog.id]={};
    const clash={};
    Object.keys(sessions).forEach(function(k){
      ((sessions[k].exercises)||[]).forEach(function(ex){
        if(!ex || !ex.name) return;
        const seen=index[ex.name];
        if(!seen){ index[ex.name]=ex; return; }
        if((seen.load||"")!==(ex.load||"") || (seen.bwPct||100)!==(ex.bwPct||100)) clash[ex.name]=true;
      });
    });
    Object.keys(clash).forEach(function(n){ index[n]=null; });
  }
  return index[name]||null;
}
function loadTypeOf(e, person){
  if(!e) return "";
  if(e.load) return e.load;
  const def=programExerciseByName(e.name, person);
  return (def && def.load) || "";
}
function loadPctOf(e, person){
  const src = (e && e.load) ? e : programExerciseByName(e && e.name, person);
  const pct = src && src.bwPct;
  return (pct && pct>0) ? Math.min(100, pct) : 100;
}
// Bodyweight as at a session's date: the nearest weigh-in on or before it (so
// old sessions stay scored at the weight you actually were), else the earliest
// one after, else the current figure from Settings.
function bodyweightOn(person, date){
  const list=bwFor(person);
  let best=null;
  for(let i=0;i<list.length;i++){ if(list[i].date<=date) best=list[i]; else break; }
  if(!best && list.length) best=list[0];
  if(best) return best.kg;
  const pi=state.people.indexOf(person);
  const w=parseFloat(pi>=0 ? state.weights[pi] : NaN);
  return isNaN(w) ? null : w;
}
// What one set actually loaded, in kg. Takes either a logged entry or a program
// exercise - both carry the load flags.
function setLoad(e, typed, person, date){
  const type=loadTypeOf(e, person);
  const v=parseFloat(typed);
  if(!type) return v;
  const bw=bodyweightOn(person, date);
  if(bw==null) return v; // never weighed in: nothing better to do than take the number typed
  const own=bw*(loadPctOf(e, person)/100);
  const add=isNaN(v)?0:v;
  return Math.max(0, type==="assist" ? own-add : own+add);
}

// ---- In-progress log form (drafts + timers) ----
// Kept in their own localStorage key, never in the export/sync payload: an
// unsaved half-entered form is this device's work-in-progress, not shared data.
// These used to be memory-only, which is why entries "cleared randomly during a
// workout" - a phone that backgrounds the app long enough for the browser to
// discard the page reloads into an empty form. Anything older than a session's
// worth of hours is dropped rather than resurfacing days later.
const DRAFT_KEY = KEY + "_drafts";
const DRAFT_TTL_MS = 12*60*60*1000;
function loadDrafts(){
  try{
    const d=JSON.parse(localStorage.getItem(DRAFT_KEY));
    if(d && d.savedAt && (Date.now()-d.savedAt) < DRAFT_TTL_MS)
      return {drafts:d.drafts||{}, timers:d.timers||{}, extras:d.extras||{}, rests:d.rests||{}, ticks:d.ticks||{}};
  }catch(e){}
  return {drafts:{}, timers:{}, extras:{}, rests:{}, ticks:{}};
}
function saveDrafts(){
  sbDraftsSaved();
  try{
    if(!Object.keys(formDrafts).length && !Object.keys(sessionTimers).length && !Object.keys(formExtras).length && !Object.keys(restStarts).length && !Object.keys(exTicks).length){
      localStorage.removeItem(DRAFT_KEY); return;
    }
    localStorage.setItem(DRAFT_KEY, JSON.stringify({savedAt:Date.now(), drafts:formDrafts, timers:sessionTimers, extras:formExtras, rests:restStarts, ticks:exTicks}));
  }catch(e){}
}
// Restored here rather than where they're declared: DRAFT_KEY isn't initialised
// yet at that point (const, same script).
const restoredDrafts = loadDrafts();
formDrafts = restoredDrafts.drafts;
sessionTimers = restoredDrafts.timers;
formExtras = restoredDrafts.extras;
restStarts = restoredDrafts.rests;
exTicks = restoredDrafts.ticks;

function toast(msg, ms){
  const t=document.getElementById("toast"); t.textContent=msg; t.classList.add("show");
  clearTimeout(t._t); t._t=setTimeout(()=>t.classList.remove("show"),ms||1800);
}
const esc = s => String(s==null?"":s).replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
const possessive = n => /s$/i.test(n) ? n+"'" : n+"'s";
const todayStr = ()=> new Date().toISOString().slice(0,10);
// Today's calendar date in the phone's own time zone. Sessions, meals and weigh-ins all
// roll over at midnight. todayStr() is the UTC date, which in BST dates a 00:30 entry the
// day before. `now` is injectable for tests.
function localDateStr(now){
  var d = now ? new Date(now) : new Date();
  var m=d.getMonth()+1, day=d.getDate();
  return d.getFullYear()+"-"+(m<10?"0":"")+m+"-"+(day<10?"0":"")+day;
}
// The local date of this week's Monday, the day a food target's week starts.
function localMondayStr(now){
  var d = now ? new Date(now) : new Date();
  d.setDate(d.getDate()-((d.getDay()+6)%7));
  return localDateStr(d);
}
// Splits a session's exercises into render blocks: contiguous runs sharing a
// groupId become {type:"group", groupId, eis:[...]}, everything else is
// {type:"single", eis:[i]}. Shared by the Program editor and the Log form so
// both agree on what counts as a superset - grouped members are always kept
// adjacent (see move()/groupSelected()), so a simple contiguous scan suffices.
function exerciseBlocks(exercises){
  const blocks=[]; let i=0;
  while(i<exercises.length){
    const gid=exercises[i].groupId;
    if(gid){
      const eis=[i]; let j=i+1;
      while(j<exercises.length && exercises[j].groupId===gid){ eis.push(j); j++; }
      blocks.push({type:"group", groupId:gid, eis});
      i=j;
    } else {
      blocks.push({type:"single", eis:[i]});
      i++;
    }
  }
  return blocks;
}
// A session's weekdays are `days`, a list of weekday names, and `day` is the first of them (or
// "Optional" when it has none), which older code and the coach server still read. A session
// with only `day` has just that weekday. Anything that isn't a weekday name - "Optional" - falls
// through to 99 below, so it sorts to the bottom of the list, and can never match in
// sessionForDate, so the calendar never opens it for you. That's what "optional" means here: it
// exists in the program and you can pick it any day you fancy it, but it isn't part of the week
// and nothing nags you about it. `autoPick` is {weekday: true} where the session is that day's
// pick whenever several sessions share it.
const DOW={monday:1,tuesday:2,wednesday:3,thursday:4,friday:5,saturday:6,sunday:7};
const DAY_NAMES=["Monday","Tuesday","Wednesday","Thursday","Friday","Saturday","Sunday"];
function daysOf(s){
  const listed=Array.isArray(s.days) ? s.days : [s.day];
  return DAY_NAMES.filter(function(d){ return listed.some(function(x){ return String(x||"").toLowerCase()===d.toLowerCase(); }); });
}
const dayText=s=>daysOf(s).join(", ")||"Optional";
const isOptional=s=>String(s.day||"").toLowerCase()==="optional" || (Array.isArray(s.days) && !s.days.length);
function setSessionDays(s, days){
  s.days=DAY_NAMES.filter(function(d){ return days.indexOf(d)>=0; });
  s.day=s.days[0]||"Optional";
  Object.keys(s.autoPick||{}).forEach(function(d){ if(s.days.indexOf(d)<0) delete s.autoPick[d]; });
  if(s.autoPick && !Object.keys(s.autoPick).length) delete s.autoPick;
}
function orderedKeys(prog){
  prog=prog||progOf();
  return prog.order.filter(function(k){ return prog.sessions[k]; }).sort(function(a,b){
    var da=DOW[(daysOf(prog.sessions[a])[0]||"").toLowerCase()]||99;
    var db=DOW[(daysOf(prog.sessions[b])[0]||"").toLowerCase()]||99;
    return da-db;
  });
}
// A session can belong to one person (`person` on the session). The run sessions
// are prescribed individually - opposite limiters, different rep counts - so the
// other person should never be offered one, on the calendar or in the picker.
// No `person` means it belongs to everybody, which is every session that existed
// before this, so nothing changes for them.
function ownsSession(k, p){
  var o=(progOf(p).sessions[k]||{}).person;
  return !o || o===p;
}
// The sessions the active person can actually log. The Program tab deliberately
// doesn't use this - both of you can see and edit the whole plan there.
function myKeys(){
  var p=state.people[state.activePerson];
  return orderedKeys().filter(function(k){ return ownsSession(k,p); });
}

function sessionForDate(dstr){
  var wd=new Date(dstr+"T12:00:00").getDay();
  var wanted=DAY_NAMES[(wd+6)%7], target=wanted.toLowerCase();
  var me=state.people[state.activePerson];
  var keys=progOf().order.filter(function(k){
    return daysOf(progOf().sessions[k]).indexOf(wanted)>=0 && ownsSession(k, me);
  });
  // 0. A one-week swap from the coach, which beats everything below. Checked
  // Before the single-session shortcut on purpose: the session it names is
  // usually an Optional one, sitting outside the week precisely so it never
  // turns up unasked, so it is not among `keys` and there is nothing to tie-break.
  // This is what lets the Mobility assessment have no day of its own and still be
  // put on a Wednesday when the coach wants a re-test.
  var swap=liveSessionSwap();
  if(swap && String(swap.day||"").toLowerCase()===target){
    var sk=sessionKeyByName(swap.session);
    if(sk && ownsSession(sk, me)) return sk;
  }
  if(keys.length<2) return keys[0];
  // A session marked as the pick for this weekday wins over the rules below.
  var picked=keys.filter(function(k){ return (progOf().sessions[k].autoPick||{})[wanted]; })[0];
  if(picked) return picked;
  // A lift and its cardio on the same day: the first one in program order not yet logged today.
  var cardio=keys.filter(function(k){ return isCardioSession(progOf().sessions[k]); });
  if(cardio.length && cardio.length<keys.length){
    var done=state.logs.filter(function(l){ return l.person===me && l.date===dstr; }).map(function(l){ return l.sessionKey; });
    return keys.filter(function(k){ return done.indexOf(k)<0; })[0] || keys[0];
  }
  // More than one session on this weekday - the two cardio sessions share
  // Wednesday. Which one is it today?
  //   1. the coach's assignment, if it's still live (see nextCardioCard)
  //   2. otherwise alternate: whichever of them you did not do last
  //   3. otherwise program.order decides, as it always did
  var live=liveNextCardio();
  if(live){
    var picked=keys.filter(function(k){ return progOf().sessions[k].name===live.session; })[0];
    if(picked) return picked;
  }
  var alt=alternatedKey(keys);
  return alt || keys[0];
}
// Of several sessions sharing a day, the one whose turn it is: the one you did
// least recently. Previously order[0] always won, so the alternation was a
// convention you had to remember and a skipped week silently flipped it.
function alternatedKey(keys){
  var p=state.people[state.activePerson];
  var names={};
  keys.forEach(function(k){ names[progOf().sessions[k].name]=k; });
  var seen={}, logs=state.logs.filter(function(l){ return l.person===p; })
    .sort(function(a,b){ return a.date<b.date?1:a.date>b.date?-1:b.id-a.id; });
  // Newest first, so the first time we meet a name is the last time it was done.
  logs.forEach(function(l){ if(names[l.sessionName] && !(l.sessionName in seen)) seen[l.sessionName]=l.date; });
  // Anything never done comes first - that's the one that's overdue.
  var never=keys.filter(function(k){ return !(progOf().sessions[k].name in seen); });
  if(never.length) return never[0];
  var oldest=null;
  keys.forEach(function(k){
    var d=seen[progOf().sessions[k].name];
    if(oldest===null || d<seen[progOf().sessions[oldest].name]) oldest=k;
  });
  return oldest;
}
// The coach's next-cardio assignment, or null once it's been used up. It's spent
// the moment a cardio session is logged on or after the day it was written: the
// advice was for that session, and leaving it up would have a fortnight-old
// prescription still choosing which session Wednesday opens.
// An assignment naming a session that no longer exists is dead. Renaming a run
// session is normal - it happens whenever its content changes shape - and every
// lookup here resolves by NAME, so a rename orphans the assignment silently. Left
// unguarded, Home keeps a fortnight-old prescription up, still badged "assigned",
// for a session nobody can open. Both people hit this when the run sessions were
// renamed in the term reset.
function nextCardioLives(nc){
  if(!nc || !nc.session) return false;
  var ss=progOf().sessions;
  return Object.keys(ss).some(function(k){ return (ss[k]||{}).name===nc.session; });
}
// The coach's one-week session swap, or null once it's been used or gone stale.
//
// Same shape and the same three guards as the cardio assignment above, for the
// same reasons: it names a session by NAME so a rename orphans it (hence the
// existence check), and it is SPENT the moment that session is logged on or after
// the day it was written, so a fortnight-old instruction can't still be moving
// sessions around. Unlike the cardio one it also carries the day it applies to -
// the session it names usually has no day of its own.
function liveSessionSwap(){
  var p=state.people[state.activePerson];
  var sw=coachOf(p).sessionSwap;
  if(!sw || !sw.session || !sw.day || !sw.updated) return null;
  if(!sessionKeyByName(sw.session)) return null;
  var since=String(sw.updated).slice(0,10);
  var done=state.logs.some(function(l){
    return l.person===p && String(l.date)>=since && l.sessionName===sw.session;
  });
  return done ? null : sw;
}
function liveNextCardio(){
  var p=state.people[state.activePerson];
  var nc=coachOf(p).nextCardio;
  if(!nc || !nc.session || !nc.updated) return null;
  if(!nextCardioLives(nc)) return null;
  var since=String(nc.updated).slice(0,10);
  var done=state.logs.some(function(l){
    if(l.person!==p || String(l.date)<since) return false;
    return (l.entries||[]).some(function(e){ return isRunning(e)||isIntervalEntry(e, p); });
  });
  return done ? null : nc;
}
// Every cols reader tolerates an entry without one (hand-edited store, an import,
// an older client): a throw here inside renderHome blanked the whole Home view.
function isLoadCol(c){ return /kg|assist/i.test(c); }
function isLifting(ex){ const c=ex.cols||[]; return isLoadCol(c[0]) && /rep/i.test(c[1]); }
// An entry's working sets: its rows without the warm-up ones.
function workRows(e){ const wu=e.warmup||[]; return e.rows.filter(function(r,ri){ return wu.indexOf(ri)<0; }); }
// A hold recorded by time: weight in the first column, seconds in the second. The
// program carries the stopwatch settings in `timed`; a logged entry carries `timed:true`.
function isTimed(ex){ return !!(ex && ex.timed); }
function holdWeight(v){ return parseFloat(v)||0; }
// Longest hold at exactly this weight, so a heavier hold is its own record. 0 = none yet.
function holdBestSoFar(person, exerciseName, weight){
  var best=(logIndex(person).holds.get(exerciseName)||{})[weight];
  return best===undefined ? 0 : best;
}
function fmtHold(sec){ return sec<60 ? sec+" s" : fmtMmSs(sec); }
// A logged hold reads "40 s", or "5 kg x 40 s" with weight on.
function isHoldCols(cols){ return isLoadCol(cols[0]||"") && /\(s\)/i.test(cols[1]||""); }
function holdText(vals){ const w=holdWeight(vals[0]); return (w?w+" kg x ":"")+fmtHold(parseRest(vals[1])); }
// Weight x reps sets only: a timed hold, a run or metres on an erg is not volume
// (the Ski erg's 250 m x 57 s once added 14,250 kg to an Upper B). Worked out from
// the sets every time rather than read from the saved total, so a log saved under
// the old maths adds up the same as a new one.
function logVolume(l){
  var v=0;
  (l.entries||[]).forEach(function(en){
    if(!isLifting(en) || isTimed(en)) return;
    workRows(en).forEach(function(r){
      var w=setLoad(en, r[0], l.person, l.date), reps=parseInt(r[1],10);
      if(!isNaN(w)&&!isNaN(reps)) v+=w*reps;
    });
  });
  return Math.round(v);
}
// A running exercise carries both a distance and a time column (any order),
// which lets us auto-compute pace. Rows are splits.
function isRunning(ex){ const c=ex.cols||[]; return c.some(x=>/dist/i.test(x)) && c.some(x=>/time/i.test(x)); }
// Does a Garmin activity correspond to this exercise? Every run does, but so does
// an interval piece whose columns are paces rather than distance+time - those are
// still recorded on the watch. Kept separate from isRunning() on purpose: that one
// drives pace auto-compute, splits and the run importer, which only make sense for
// a real distance+time entry. This one only decides "expect a Garmin activity".
function isGarminCardio(ex){ return isRunning(ex) || ex.garminRun===true; }
// Does the Garmin sync apply to this SESSION? Only cardio sessions use it. It is a
// property of the session, not of anything
// inside it - Upper B is a lifting day that happens to contain a ski erg, and
// flagging it meant every Upper B was tagged "awaiting run" and could never clear,
// because the matcher only ever accepts runs.
//
// Deliberately an explicit flag rather than something derived. "Contains a cardio
// exercise" is exactly what broke; "leads with one" would work on today's program
// and break the first time a session is reordered, which is already on the backlog.
function isCardioSession(sess){ return !!(sess && sess.cardio === true); }
// A flexibility test measures a distance in centimetres - the gap from your
// fingertips to the floor, how far your foot sits from the wall - rather than a
// load. It is never a lifting entry, so it stays off the records table, out of
// session volume and off the Lifts chart, where a gap plotted on an axis
// labelled "Top-set weight" would be worse than no chart at all.
function isFlexTest(ex){ return /^cm$/i.test(String((ex.cols||[])[0]||"").trim()) && !isLifting(ex); }
// Most tests are a gap you want to close. Ankle range is the exception: the
// further your foot sits from the wall, the more dorsiflexion you have.
function flexBetterHigher(ex){ return !!ex && ex.betterWhen==="higher"; }

// Which exercises offer an RPE rating. Effort is worth rating on anything you
// actually work at, so this is a blocklist rather than an allowlist: the only
// rows it leaves out are the free-text warm-up and cool-down ones (Min/Notes),
// which aren't an effort at all. isLifting()/isGarminCardio() used to be the
// gate, and both need a Reps or a Time column - so Walking/sandbag lunges
// (Weight + Distance) had no RPE.
function ratesRpe(ex){ return !(ex.cols||[]).some(c=>/note/i.test(c)); }
// Could this lift have been done on a Smith machine? Just a tick, and only so the
// coach can read it. The weight is the same, so it does not split the trend or
// the PR, the way a renamed exercise would. Without the tick the coach had to ask
// for it in the Notes column each time.
//
// Name-matched rather than configured, because a tick on every lifting exercise is
// clutter and a setup step for one flag is worse. On the current program it shows
// on exactly Bench press, Back squat, Shoulder press and Bulgarian split squat, and
// stays off the dumbbell press, the hack squat, the cables and the deadlift.
function usesSmith(ex){
  const n=String(ex.name||"").toLowerCase();
  if(!isLifting(ex)) return false;
  if(/\bdb\b|dumbbell|hack|goblet|leg press|pallof|cable|machine|kettlebell|sandbag/.test(n)) return false;
  // Anything done with a barbell - RDL first, because it had been
  // logged both ways and the two setups were trending as one line.
  return /bench|shoulder press|overhead press|chest press|\bsquat\b|deadlift|\brdl\b|hip thrust|good morning|barbell|bent.?over row|\bclean\b/.test(n);
}
function colIndex(ex, re){ const c=ex.cols||[]; for(var i=0;i<c.length;i++){ if(re.test(c[i])) return i; } return -1; }
function parseTimeToMin(s){
  s=String(s).trim(); if(!s) return NaN;
  if(s.indexOf(":")>=0){ var p=s.split(":"); return (parseFloat(p[0])||0) + (parseFloat(p[1])||0)/60; }
  return parseFloat(s); // bare number = decimal minutes
}
function fmtPace(minPerKm){
  if(!isFinite(minPerKm)||minPerKm<=0) return "";
  var m=Math.floor(minPerKm), s=Math.round((minPerKm-m)*60);
  if(s===60){ m++; s=0; }
  return m+":"+(s<10?"0":"")+s;
}
// Fill a running row's pace column (min/km) from its distance + time.
function updatePace(tr, ex){
  var di=colIndex(ex,/dist/i), ti=colIndex(ex,/time/i), pi=colIndex(ex,/pace/i);
  if(di<0||ti<0||pi<0) return;
  var dInp=tr.querySelector('[data-c="'+di+'"]'), tInp=tr.querySelector('[data-c="'+ti+'"]'), pInp=tr.querySelector('[data-c="'+pi+'"]');
  if(!dInp||!tInp||!pInp) return;
  var dist=parseFloat(dInp.value), tmin=parseTimeToMin(tInp.value);
  pInp.value = (!isNaN(dist)&&dist>0&&!isNaN(tmin)&&tmin>0) ? fmtPace(tmin/dist) : "";
}
function fmtMmSs(sec){ sec=Math.round(sec); var m=Math.floor(sec/60), s=sec%60; return m+":"+(s<10?"0":"")+s; }
// Parse a Garmin/Strava TCX: each <Lap> -> one split {km, sec}.
function parseTcx(doc){
  const laps=[], nodes=doc.getElementsByTagName("Lap");
  for(let i=0;i<nodes.length;i++){
    const dm=nodes[i].getElementsByTagName("DistanceMeters")[0];
    const tt=nodes[i].getElementsByTagName("TotalTimeSeconds")[0];
    const km=dm?parseFloat(dm.textContent)/1000:NaN, sec=tt?parseFloat(tt.textContent):NaN;
    if(!isNaN(km)&&!isNaN(sec)) laps.push({km, sec});
  }
  return laps;
}
function haversineM(la1,lo1,la2,lo2){
  const R=6371000, rad=x=>x*Math.PI/180;
  const dLa=rad(la2-la1), dLo=rad(lo2-lo1);
  const a=Math.sin(dLa/2)**2+Math.cos(rad(la1))*Math.cos(rad(la2))*Math.sin(dLo/2)**2;
  return 2*R*Math.asin(Math.sqrt(a));
}
// Parse a GPX: no laps, so sum trackpoint legs into one summary {km, sec}.
function parseGpx(doc){
  const pts=doc.getElementsByTagName("trkpt");
  if(pts.length<2) return [];
  let dist=0, t0=null, t1=null, prev=null;
  for(let i=0;i<pts.length;i++){
    const lat=parseFloat(pts[i].getAttribute("lat")), lon=parseFloat(pts[i].getAttribute("lon"));
    if(isNaN(lat)||isNaN(lon)) continue;
    if(prev) dist+=haversineM(prev.lat,prev.lon,lat,lon);
    prev={lat,lon};
    const te=pts[i].getElementsByTagName("time")[0];
    if(te){ const t=new Date(te.textContent); if(!isNaN(t)){ if(!t0)t0=t; t1=t; } }
  }
  const km=dist/1000; if(km<=0) return [];
  return [{km, sec:(t0&&t1)?(t1-t0)/1000:0}];
}
// Fill a running exercise's rows (splits) on the log form from a TCX/GPX file.
function importRunIntoCard(text, ex, card){
  let doc;
  try{ doc=new DOMParser().parseFromString(text, "application/xml"); }catch(e){ toast("Couldn't read that file"); return; }
  if(doc.getElementsByTagName("parsererror").length){ toast("That file isn't valid TCX/GPX"); return; }
  let laps=parseTcx(doc); if(!laps.length) laps=parseGpx(doc);
  if(!laps.length){ toast("No run data found in file"); return; }
  const di=colIndex(ex,/dist/i), ti=colIndex(ex,/time/i);
  const tb=card.querySelector("tbody");
  while(tb.rows.length<laps.length){
    tb.insertAdjacentHTML("beforeend", setRowHtml(tb.rows.length+1, ex, "-"));
    wireSetRow(tb.rows[tb.rows.length-1], ex, cardBestWeight(ex));
  }
  laps.forEach((lap,i)=>{
    const inputs=tb.rows[i].querySelectorAll('[data-c]');
    if(di>=0&&inputs[di]) inputs[di].value=Math.round(lap.km*100)/100;
    if(ti>=0&&inputs[ti]) inputs[ti].value=fmtMmSs(lap.sec);
    updatePace(tb.rows[i], ex);
  });
  startTimerIfIdle();
  toast(laps.length+" split"+(laps.length>1?"s":"")+" imported");
}
// The rep range in a target. "3x8-12" -> 8-12, and "2x5 light" -> 5-5: a single
// count used to give nothing, so ticking a blank Back squat (technique) set never
// filled its reps. Falls back to any bare "8-12".
function parseRange(target){
  const s=String(target||"");
  let m=s.match(/(\d+)\s*x\s*(\d+)(?:\s*-\s*(\d+))?/i);
  if(m) return {low:+m[2], high:+(m[3]||m[2])};
  m=s.match(/(\d+)\s*[-]\s*(\d+)/);
  return m? {low:+m[1],high:+m[2]} : null;
}
// The reps to aim for on an exercise with a Reps column, and which column that is. null when there is
// no such column, or when the target counts time or distance ("6 x 10 s", "6 x 400m").
function repsGoal(ex){
  const col=colIndex(ex, /rep/i), target=String(ex.target||"");
  if(col<0 || isTimed(ex) || /x\s*\d+(\s*-\s*\d+)?\s*(:|(s|secs?|seconds?|m|mins?|minutes?|km|cal)\b)/i.test(target)) return null;
  const range=parseRange(target);
  return range && {col, low:range.low, high:range.high};
}
// A lifting target as its parts, for the setup dialog: "3x8-12 each leg" ->
// {min:8, max:12, extra:"each leg"}. null when it doesn't read that way.
function splitTarget(target){
  const m=String(target||"").match(/^\s*\d+\s*x\s*(\d+)(?:\s*-\s*(\d+))?\s*(.*)$/i);
  return m ? {min:+m[1], max:+(m[2]||m[1]), extra:m[3].trim()} : null;
}
// ...and back. The sets count comes from the Sets box, so target and rows can't
// disagree any more.
function joinTarget(sets, min, max, extra){
  if(!min) return extra||"-";
  return sets+"x"+min+(max && max!==min ? "-"+max : "")+(extra?" "+extra:"");
}
// Suggested rest, stored in seconds. Accepts "2:30", "150", "90s" or "2m".
function parseRest(v){
  v=String(v||"").trim().toLowerCase(); if(!v) return 0;
  let m=v.match(/^(\d+):(\d{1,2})$/); if(m) return (+m[1])*60+(+m[2]);
  m=v.match(/^(\d+)\s*m(in)?$/); if(m) return (+m[1])*60;
  m=v.match(/^(\d+)\s*s?$/); if(m) return +m[1];
  return 0;
}

function renderPeople(){
  // Self-heal: if the active slot has no account but the other one does (e.g.
  // right after a skip, or stale data), point activePerson at the real one.
  if(!state.people[state.activePerson] && state.people[1-state.activePerson]) state.activePerson=1-state.activePerson;
  // Drive the app accent (via CSS --brand) and chrome colour off the active person's chosen swatch.
  document.documentElement.setAttribute("data-color", (state.colors&&state.colors[state.activePerson])||"navy");
  updateMeta();
  const el=document.getElementById("ptoggle");
  let html="";
  state.people.forEach((n,i)=>{
    if(n) html+='<button data-p="'+i+'" class="'+(state.activePerson===i?'active':'')+'">'+esc(n)+'</button>';
  });
  const emptySlot=state.people.findIndex(n=>!n);
  if(emptySlot>=0 && state.people.some(n=>n)) html+='<button class="mini" data-addperson="'+emptySlot+'">+ Add</button>';
  el.innerHTML=html;
  el.querySelectorAll("[data-p]").forEach(b=>b.onclick=()=>{
    if(+b.dataset.p===state.activePerson) return;
    captureDraft();
    const from=state.people[state.activePerson];
    sessionOf[from]=curSession;
    state.activePerson=+b.dataset.p;
    const to=state.people[state.activePerson];
    if(progOf(to).id!==progOf(from).id) curSession=progOf(to).sessions[sessionOf[to]] ? sessionOf[to] : (sessionForDate(curDate)||progOf(to).order[0]);
    save(); renderPeople(); renderView();
    if(activeTab==="log" && formDrafts[draftKey()])
      toast("Restored "+possessive(state.people[state.activePerson])+" unsaved entry");
  });
  el.querySelectorAll("[data-addperson]").forEach(b=>b.onclick=()=>renderCreateAccount(+b.dataset.addperson));
}
// Header: today's date small above, the screen's name big. Called from renderView.
const TAB_TITLES={home:"Home", log:"Logging", history:"History", progress:"Progress", edit:"Program", help:"Guide"};
function setHeader(title){
  document.getElementById("hdrKicker").textContent =
    new Date().toLocaleDateString("en-GB",{weekday:"short", day:"numeric", month:"short"});
  document.getElementById("hdrTitle").textContent = title;
}
function updateHeader(){
  setHeader(TAB_TITLES[activeTab]||"Training Tracker");
  // While logging, the small line is the workout time instead of the date, so it
  // stays on screen however far down the form you are. Per person,
  // like the timer itself: switching person shows theirs.
  if(activeTab==="log"){
    const tm=getTimer(), sec=timerElapsed(tm);
    if(tm.running || sec>0) document.getElementById("hdrKicker").textContent =
      "Workout "+fmtDuration(sec)+(tm.running?"":" · paused");
  }
}
// Full-screen-ish onboarding card: no account exists yet (slotIndex 0), or an
// existing account is offering to add a second (slotIndex 1, skippable).
function renderCreateAccount(slotIndex){
  document.getElementById("tabs").style.display="none";
  document.getElementById("ptoggle").style.display="none";
  document.getElementById("settingsBtn").style.display="none";
  const isSecond = slotIndex===1 && state.people[0];
  setHeader(isSecond?"Add account":"Welcome");
  // Design v3: centred, with an app mark that takes on whichever colour is
  // picked (data-c on the card drives --ca in css/styles.css), so you see your
  // colour before the account exists.
  let html='<div class="card ca-card" id="caCard">'
    + '<div class="ca-mark">'+ico("dumbbell")+'</div>'
    + '<h2 class="ca-title">'+(isSecond?"Add a second account":"Welcome")+'</h2>'
    + '<div class="hint" style="margin:0 0 18px">'+(isSecond
        ?"Optional - this device can be shared by up to two people."
        :"Give your tracker a name and a colour to get started. Nothing is sent anywhere; it's saved on this device."
        +(setupPending?" A family setup code is ready: once your account exists, this phone connects to the family storage.":""))+'</div>'
    + '<label class="fld" style="margin-bottom:14px;text-align:left">Name<input id="caName" type="text" placeholder="e.g. Alex" autocomplete="off"></label>'
    + '<label class="fld" style="margin-bottom:20px;text-align:left">Colour<div class="swatchpick" id="caColor"></div></label>'
    + '<button class="btn btn-primary" id="caCreate" style="width:100%">Create account</button>'
    + (isSecond?'<button class="btn btn-ghost" id="caSkip" style="width:100%;margin-top:8px">Skip - just me for now</button>':"")
    + '</div>';
  document.getElementById("view").innerHTML=html;
  const colorEl=document.getElementById("caColor");
  const otherColor = state.people[1-slotIndex] ? state.colors[1-slotIndex] : null;
  renderSwatchPicker(colorEl, firstAvailableSwatch(otherColor), otherColor);
  wireSwatchPicker(colorEl);
  const caCard=document.getElementById("caCard");
  caCard.dataset.c=readSwatchPicker(colorEl);
  colorEl.addEventListener("click", ()=>{ caCard.dataset.c=readSwatchPicker(colorEl); });
  const reveal=()=>{
    document.getElementById("tabs").style.display="";
    document.getElementById("ptoggle").style.display="";
    document.getElementById("settingsBtn").style.display="";
  };
  document.getElementById("caCreate").onclick=()=>{
    const nm=(document.getElementById("caName").value||"").trim();
    if(!nm){ toast("Enter a name"); return; }
    state.people[slotIndex]=nm;
    state.colors[slotIndex]=readSwatchPicker(colorEl);
    state.activePerson=slotIndex;
    save(); reveal(); renderPeople(); renderView();
    toast("Welcome, "+nm+"!");
    setupResume();
  };
  if(isSecond){
    document.getElementById("caSkip").onclick=()=>{ reveal(); renderPeople(); renderView(); };
  }
}
document.getElementById("tabs").querySelectorAll("button").forEach(b=>{
  b.onclick=()=>switchTab(b.dataset.tab);
});
// Wired once here rather than in renderLog: the bar lives outside #view, so it
// survives every re-render and would otherwise collect a handler per render.
document.getElementById("restBar").onclick=stopRest;

function latestLog(person, sessionKey){
  return state.logs.filter(l=>l.person===person && l.sessionKey===sessionKey)
    .sort((a,b)=> (a.date<b.date?1:a.date>b.date?-1: (a.id<b.id?1:-1)))[0];
}
// One pass over a person's logs, by exercise name and counting only the first entry of
// that name in each log: the latest entry ({log, entry}), the best working-set load, and
// for timed holds the longest hold at each weight.
function newLogIndex(){ return {latest:new Map(), best:new Map(), holds:new Map()}; }
// Adds one log to an index from newLogIndex.
function indexLog(idx, l, person){
  const seen=new Set(), seenTimed=new Set();
  (l.entries||[]).forEach(function(e){
    const work=e.rows ? workRows(e) : [];
    if(isTimed(e) && !seenTimed.has(e.name)){
      seenTimed.add(e.name);
      const byWeight=idx.holds.get(e.name)||{};
      idx.holds.set(e.name, byWeight);
      work.forEach(function(r){ const w=holdWeight(r[0]), cur=byWeight[w]; byWeight[w]=Math.max(cur===undefined?0:cur, parseRest(r[1])); });
    }
    if(seen.has(e.name)) return;
    seen.add(e.name);
    const last=idx.latest.get(e.name);
    if(!last || l.date>last.log.date || (l.date===last.log.date && l.id>last.log.id)) idx.latest.set(e.name, {log:l, entry:e});
    work.forEach(function(r){
      const w=setLoad(e, r[0], person, l.date), top=idx.best.get(e.name);
      if(!isNaN(w) && (top===undefined || w>top)) idx.best.set(e.name, w);
    });
  });
}
function logIndex(person){
  if(personIndex[person]) return personIndex[person];
  const idx=personIndex[person]=newLogIndex();
  state.logs.forEach(function(l){ if(l.person===person) indexLog(idx, l, person); });
  return idx;
}
// The earlier bests a PR is measured against: the best working load of a name (-Infinity when none),
// and the longest hold of a name at a weight (0 when none).
function prevBestLookup(idx){
  return {
    best:function(name){ const b=idx.best.get(name); return b===undefined ? -Infinity : b; },
    hold:function(name, weight){ const b=(idx.holds.get(name)||{})[weight]; return b===undefined ? 0 : b; }
  };
}
// ---- Progression rule: the weight to aim for next time on a lifting exercise ----
// Pure functions that read no state. mcp-coach/progression.py is the Python copy, and both
// run mcp-coach/progression_cases.json, so change them together.
const PROG_MERGE=0.3;       // typed weights this close are one machine setting
const PROG_GAP_SAME=0.5;    // step gaps this close are the same gap
const PROG_REACH=1.5;       // the next rung counts only within this many steps
const PROG_DB_BIG=10;       // dumbbells go up by 2 from this weight, by 1 below it
const PROG_BARBELL=/\b(barbell|deadlift|squat|bench press)\b/i;
const PROG_NOT_BARBELL=/\b(hack|machine|smith|cable|goblet|bulgarian|split|db|dumbbell)\b/i;
const PROG_DUMBBELL=/\b(db|dumbbell|hammer curl)\b/i;
const PROG_LOWER=["quads","glutes","hamstrings"];
function progNum(x){ const v=parseFloat(x); return isNaN(v) ? null : v; }
function progRound(x){ return x>=0 ? Math.floor(x*100+0.5)/100 : -Math.floor(-x*100+0.5)/100; }
// "Step: Seated row = 2.5" lines -> {name: step}. A line with anything but one number is ignored.
function parseStepLines(text){
  const out={};
  String(text||"").split(/\r?\n/).forEach(function(line){
    const m=line.match(/^\s*step:\s*(.+?)\s*=\s*(\d+(?:\.\d+)?)\s*$/i);
    if(m && +m[2]>0) out[m[1]]=+m[2];
  });
  return out;
}
// One summary per logged session, oldest first: the working weight w (the most common typed
// one, ties to the heavier load), how many working rows are at it (n), their reps, and whether
// any working row was a miss (reps blank or under the range bottom, or not ticked).
function progHistory(entries, low, assist){
  const out=[];
  entries.forEach(function(e){
    const warm=e.warmup||[], done=Array.isArray(e.done) ? e.done : null;
    const rows=[];
    (e.rows||[]).forEach(function(r,i){ if(warm.indexOf(i)<0) rows.push([i,r||[]]); });
    const counts=new Map();
    rows.forEach(function(x){ const v=progNum(x[1][0]); if(v!==null) counts.set(v,(counts.get(v)||0)+1); });
    let w=null;
    counts.forEach(function(c,v){
      if(w===null || c>counts.get(w) || (c===counts.get(w) && (assist ? v<w : v>w))) w=v;
    });
    if(w===null) return;
    let miss=false;
    const reps=[];
    rows.forEach(function(x){
      const n=progNum(x[1][1]);
      if(n===null || n<low || (done && done.indexOf(x[0])<0)) miss=true;
      if(progNum(x[1][0])===w) reps.push(n||0);
    });
    out.push({w:w, n:reps.length, reps:reps, total:reps.reduce(function(a,b){ return a+b; },0), miss:miss});
  });
  return out;
}
// One summary per logged session for an exercise with levels, oldest first: the working level L
// (an index into `levels`, the most common one, ties to the harder), the reps at it, whether any
// working row was a miss, and the heaviest added weight w. A row with no level, or one no longer
// in the list, reads as the first level.
function levelHistory(entries, levels, low){
  const out=[];
  entries.forEach(function(e){
    const warm=e.warmup||[], done=Array.isArray(e.done) ? e.done : null, rowLevels=e.rowLevels||[];
    const rows=[];
    (e.rows||[]).forEach(function(r,i){ if(warm.indexOf(i)<0) rows.push([i, r||[], Math.max(0, levels.indexOf(rowLevels[i]))]); });
    if(!rows.length) return;
    const counts=new Map();
    rows.forEach(function(x){ counts.set(x[2],(counts.get(x[2])||0)+1); });
    let L=null;
    counts.forEach(function(c,v){ if(L===null || c>counts.get(L) || (c===counts.get(L) && v>L)) L=v; });
    let miss=false, w=0;
    const reps=[];
    rows.forEach(function(x){
      const n=progNum(x[1][1]);
      if(n===null || n<low || (done && done.indexOf(x[0])<0)) miss=true;
      if(x[2]===L) reps.push(n||0);
      w=Math.max(w, progNum(x[1][0])||0);
    });
    out.push({L:L, n:reps.length, reps:reps, miss:miss, w:w});
  });
  return out;
}
// Hold at the working level; with every set at the range top, the next level, or load once the
// hardest level is done.
function levelResult(last, levels, sets, rng){
  const due=last.n>=sets && !last.miss && Math.min.apply(null,last.reps)>=rng.high;
  if(!due) return progResult("hold", {w:0, level:levels[last.L]});
  if(last.L+1<levels.length) return progResult("progress", {w:0, level:levels[last.L+1], flag:"Next level"});
  return progResult("zero", {w:0, level:levels[last.L], flag:"Ready for load"});
}
// The weights a machine has been used at (typed weights within PROG_MERGE are one setting) and
// the step between them: the finest gap seen at least twice. Confident needs three weights and
// every gap a whole multiple of the step.
function progLadder(weights){
  const counts=new Map();
  weights.forEach(function(w){ counts.set(w,(counts.get(w)||0)+1); });
  const groups=[];
  Array.from(counts.keys()).sort(function(a,b){ return a-b; }).forEach(function(v){
    const g=groups[groups.length-1];
    if(g && v-g[g.length-1]<=PROG_MERGE) g.push(v); else groups.push([v]);
  });
  const ladder=groups.map(function(g){
    return g.reduce(function(best,v){ return counts.get(v)>counts.get(best) ? v : best; });
  });
  const gaps=[];
  for(let i=1;i<ladder.length;i++) gaps.push(progRound(ladder[i]-ladder[i-1]));
  gaps.sort(function(a,b){ return a-b; });
  const gapGroups=[];
  gaps.forEach(function(g){
    const last=gapGroups[gapGroups.length-1];
    if(last && g-last[0]<=PROG_GAP_SAME) last.push(g); else gapGroups.push([g]);
  });
  const repeated=gapGroups.filter(function(g){ return g.length>=2; })[0];
  if(!repeated) return {ladder:ladder, step:null, confident:false};
  const mid=Math.floor(repeated.length/2);
  const step=progRound(repeated.length%2 ? repeated[mid] : (repeated[mid-1]+repeated[mid])/2);
  const tolerance=Math.max(0.4, 0.15*step);
  const whole=gaps.every(function(x){ const k=Math.floor(x/step+0.5); return k>=1 && Math.abs(x-k*step)<=tolerance; });
  return {ladder:ladder, step:step, confident:ladder.length>=3 && whole};
}
// The smallest increase to try from weight w, and where it came from: the exercise's own step
// (ex.step), a step line (override), the barbell or dumbbell rule by exercise name, a ladder
// learned from `pool` (every working weight either person logged on this name), else unknown.
function stepCore(ex, w, override, pool){
  const name=ex.name||"";
  if(+ex.step>0) return {step:+ex.step, source:"line", ladder:null};
  if(override) return {step:override, source:"line", ladder:null};
  if(PROG_BARBELL.test(name) && !PROG_NOT_BARBELL.test(name)){
    const lower=(ex.muscles||[]).some(function(m){ return PROG_LOWER.indexOf(m)>=0; });
    return {step:lower ? 5 : 2.5, source:"barbell", ladder:null};
  }
  if(PROG_DUMBBELL.test(name)) return {step:w>=PROG_DB_BIG ? 2 : 1, source:"dumbbell", ladder:null};
  const found=progLadder((pool||[]).filter(function(x){ return x>0; }));
  if(found.confident) return {step:found.step, source:"ladder", ladder:found.ladder};
  return {step:null, source:null, ladder:null};
}
// One step up (down for assisted): the next rung of the ladder when it is within reach.
function progNextWeight(w, step, ladder, assist){
  const sign=assist ? -1 : 1;
  const near=(ladder||[]).filter(function(v){ const d=sign*(v-w); return d>PROG_MERGE && d<=PROG_REACH*step+1e-9; });
  if(near.length) return assist ? Math.max.apply(null,near) : Math.min.apply(null,near);
  return Math.max(0, progRound(w+sign*step));
}
function progResult(status, o){
  return Object.assign({status:status, w:null, target:null, step:null, source:null, streak:0, stalled:false, flag:null, why:null, level:null}, o);
}
// Why the rule does not cover this exercise, or null when it does.
function progApplies(ex){
  if(!isLifting(ex)) return "not a weight x reps exercise";
  if(isTimed(ex)) return "timed hold";
  const rng=parseRange(ex.target);
  return rng && rng.low<rng.high ? null : "fixed reps";
}
// entries: this person's logged entries of one exercise, oldest first. ctx: {override, pool}.
// Progress when the latest session had at least `sets` rows at the working weight W, all at
// the range top and none missed: aim one step up (down for assisted). Otherwise hold at W.
// Stalled: the last three sessions at one weight and neither of the last two beat the one
// before on total reps at W (a session with a miss does not count as beating).
function progCore(entries, ex, ctx){
  const why=progApplies(ex);
  if(why) return progResult("off", {why:why});
  const rng=parseRange(ex.target), assist=ex.load==="assist", levels=ex.levels||[];
  if(levels.length){
    const byLevel=levelHistory(entries, levels, rng.low);
    if(!byLevel.length) return progResult("none", {level:levels[0]});
    if(byLevel[byLevel.length-1].w<=0) return levelResult(byLevel[byLevel.length-1], levels, ex.sets, rng);
  }
  const hist=progHistory(entries, rng.low, assist);
  if(!hist.length) return progResult("none");
  const last=hist[hist.length-1];
  if(last.w<=0) return assist ? progResult("zero", {w:0, flag:"Ready for load"}) : progResult("off", {why:"bodyweight"});
  let streak=1;
  while(streak<hist.length && hist[hist.length-1-streak].w===last.w) streak++;
  const due=last.n>=ex.sets && !last.miss && Math.min.apply(null,last.reps)>=rng.high;
  let stalled=false;
  if(!due && streak>=3){
    const t=hist.slice(-3);
    stalled=![[t[0],t[1]],[t[1],t[2]]].some(function(p){ return !p[1].miss && p[1].total>p[0].total; });
  }
  const found=stepCore(ex, last.w, ctx.override, ctx.pool);
  if(!due) return progResult("hold", {w:last.w, target:last.w, step:found.step, source:found.source, streak:streak, stalled:stalled, flag:stalled ? "Stalled" : null});
  if(found.step===null) return progResult("unsure", {w:last.w, target:last.w, streak:streak, flag:"Up one step"});
  return progResult("progress", {w:last.w, target:progNextWeight(last.w, found.step, found.ladder, assist), step:found.step, source:found.source, streak:streak});
}
function bestWeightSoFar(person, exerciseName){
  var best=logIndex(person).best.get(exerciseName);
  return best===undefined ? -Infinity : best;
}
function latestEntryAnywhere(person, exName){ return logIndex(person).latest.get(exName)||null; }
// ---- Progression in the app: the rule above, read from the logs on this install ----
// Per person, cleared in clearCaches: their entries by exercise name (oldest first) and the
// rule's answer for each exercise.
function progEntries(person){
  const idx=progIndex[person]||(progIndex[person]={entries:null, results:new Map()});
  if(idx.entries) return idx.entries;
  const byName=new Map();
  state.logs.filter(l=>l.person===person)
    .sort((a,b)=> a.date<b.date?-1 : a.date>b.date?1 : (a.id<b.id?-1:1))
    .forEach(function(l){
      const seen=new Set();
      (l.entries||[]).forEach(function(e){
        if(!e.rows || seen.has(e.name)) return;
        seen.add(e.name);
        if(!byName.has(e.name)) byName.set(e.name,[]);
        byName.get(e.name).push({log:l, entry:e});
      });
    });
  return idx.entries=byName;
}
// The step from a "Step: name = kg" line in a session's setup note; the open session's line wins.
function stepFor(name){
  const sessions=progOf().sessions;
  const keys=Object.keys(sessions).sort((a,b)=>(a===curSession?0:1)-(b===curSession?0:1));
  for(let i=0;i<keys.length;i++){
    const step=parseStepLines(sessions[keys[i]].setupNote)[name];
    if(step) return step;
  }
  return null;
}
// Every working weight either person has logged on this exercise name.
function progPool(name){
  const out=[];
  state.people.filter(Boolean).forEach(function(p){
    (progEntries(p).get(name)||[]).forEach(function(x){
      const warm=x.entry.warmup||[];
      (x.entry.rows||[]).forEach(function(r,i){ const w=progNum(r&&r[0]); if(w!==null && warm.indexOf(i)<0) out.push(w); });
    });
  });
  return out;
}
function progressionFor(person, ex){
  const entries=progEntries(person).get(ex.name)||[], results=progIndex[person].results, override=stepFor(ex.name);
  const key=[ex.name, ex.target, ex.sets, ex.load||"", (ex.muscles||[]).join(","), override, ex.step||"", (ex.levels||[]).join(",")].join("|");
  if(!results.has(key)) results.set(key, progCore(entries.map(x=>x.entry), ex, {override:override, pool:progPool(ex.name)}));
  return results.get(key);
}
// The coach's target for this exercise while it still applies: the person's latest log of it
// is the one it was written against.
function coachTargetFor(person, name){
  const t=(coachOf(person).targets||{})[name];
  if(!t || typeof t!=="object") return null;
  const logged=progEntries(person).get(name), latest=logged ? logged[logged.length-1].log.id : null;
  return (t.asOfLog==null ? null : t.asOfLog)===latest ? t : null;
}
// The switches: one per person, and one per exercise per person. Absent means on.
function progPersonOn(person){
  const on=((state.progression||{})[person]||{}).on;
  return !(on && on.value===false);
}
function progExOn(person, name){
  const e=(((state.progression||{})[person]||{}).ex||{})[name];
  return !(e && e.off);
}
function progOn(person, name){ return progPersonOn(person) && progExOn(person, name); }
// Flip a switch (name null for the person's own) and sync it, newest edit wins.
function progSet(person, name, value){
  if(!person) return;
  if(!state.progression) state.progression={};
  const p=state.progression[person]||(state.progression[person]={});
  if(name===null) p.on={value:value, updatedAt:Date.now()};
  else (p.ex||(p.ex={}))[name]={off:!value, updatedAt:Date.now()};
  save(); autoSync();
}
// The other switches (Settings > Profile): which parts of the app each person sees. Absent means
// on, and progression keeps its own switch above.
const FEATURES=["food","body","garmin"];
function featOn(person, key){
  if(key==="progression") return progPersonOn(person);
  const e=(((state.features||{})[person])||{})[key];
  return !(e && e.on===false);
}
function featSet(person, key, value){
  if(!person) return;
  if(key==="progression") return progSet(person, null, value);
  if(!state.features) state.features={};
  (state.features[person]||(state.features[person]={}))[key]={on:value, updatedAt:Date.now()};
  save(); autoSync();
}
// The coach's current notes for a person: empty while their Garmin and coach switch is off, so
// every coach card, note and target reads as if nothing was written.
function coachOf(person){ return featOn(person, "garmin") ? ((state.coaching||{})[person]||{}) : {}; }
const PROG_FLAGS=["Stalled", "Up one step", "Next level", "Ready for load"];
// What the Log form shows for one exercise: the weight and reps to aim for (the coach's when one
// still applies, else the rule's), the level for an exercise with levels, the line for a coach
// target, and a flag. null shows nothing.
function progTarget(person, ex){
  if(!person || !isLifting(ex) || isTimed(ex) || !progOn(person, ex.name)) return null;
  const rule=progressionFor(person, ex), coach=coachTargetFor(person, ex.name), rng=parseRange(ex.target);
  const kg=coach ? progNum(coach.kg) : rule.target;
  if((kg===null || kg===undefined) && !rule.level) return null;
  const coachReps=coach && coach.reps!=null && String(coach.reps).trim()!=="" ? String(coach.reps) : "";
  const ruleKg=rule.target!==null ? rule.target : coach && coach.rule;
  return {
    kg:kg==null ? "" : String(kg),
    level:rule.level,
    repsPh:coachReps || (rng && rng.low<rng.high ? rng.low+"-"+rng.high : ""),
    top:coachReps ? (coachReps.match(/\d+/g)||[]).pop()||"" : rng ? String(rng.high) : "",
    flag:PROG_FLAGS.indexOf(rule.flag)>=0 ? rule.flag : null,
    coachLine:coach ? 'Coach target '+kg+' kg'+(ruleKg!=null && ruleKg!==kg ? ' (rule '+ruleKg+')' : '')+(coach.why ? ': '+coach.why : '') : ""
  };
}
// Escaped display of one logged row across its columns. Lifting reads
// "weight x reps"; anything else (cardio/running) joins its filled cells.
function fmtRow(cols, r){ return esc(rowPlain(cols, r)); }
// ---- Levels: bodyweight exercises that progress by variation (ex.levels, easiest first) ----
// A logged entry keeps the level of each saved set in rowLevels, by the same index as rows.
function hasLevels(ex){ return !!(ex && Array.isArray(ex.levels) && ex.levels.length); }
function levelSelectHtml(levels, value){
  return '<select data-lv data-def="'+esc(value)+'" aria-label="Level">'+levels.map(l=>'<option'+(l===value?' selected':'')+'>'+esc(l)+'</option>').join("")+'</select>';
}
// The level a new set starts on: the rule's when it is on, else the one last used, else the first.
function levelDefault(person, ex){
  const rule=person ? progressionFor(person, ex) : {};
  if(rule.level && progOn(person, ex.name)) return rule.level;
  const logged=person ? progEntries(person).get(ex.name)||[] : [];
  const last=levelHistory(logged.slice(-1).map(x=>x.entry), ex.levels, 0)[0];
  return last ? ex.levels[last.L] : ex.levels[0];
}
// One saved set as text: "Straight legs x 12", "Straight legs +2 kg x 12", or the plain row.
function entryRowPlain(en, ri){
  const r=(en.rows||[])[ri]||[], lv=(en.rowLevels||[])[ri];
  if(!lv) return rowPlain(en.cols, r);
  return levelText(lv, parseFloat(r[0]), String(r[1]==null ? "" : r[1]).trim());
}
// A whole entry's working sets, one group per level in a row: "Bent knees 12, 12 · Straight legs 10".
// A set saved without a level reads as `first`, the way the progression rule reads it.
function levelsLastText(en, first){
  const warm=en.warmup||[], groups=[];
  (en.rows||[]).forEach(function(r, i){
    if(warm.indexOf(i)>=0) return;
    const head=levelText((en.rowLevels||[])[i]||first, parseFloat(r[0]), ""), g=groups[groups.length-1];
    const reps=String(r[1]==null ? "" : r[1]).trim()||"-";
    if(g && g.head===head) g.reps.push(reps); else groups.push({head:head, reps:[reps]});
  });
  return groups.map(g=>g.head+" "+g.reps.join(", ")).join(" · ");
}
// Runs show a single Last run line and levelled exercises a Last line, instead of a per-set column.
function lastColumn(ex){ return !isRunning(ex) && !hasLevels(ex); }
function levelText(level, kg, reps){ return level+(kg>0 ? " +"+kg+" kg" : "")+(reps ? " x "+reps : ""); }
function daysAgo(dateStr){
  return Math.round((new Date() - new Date(dateStr+"T12:00:00"))/86400000);
}
// Monday (ISO week start) of the week containing dateStr, as YYYY-MM-DD.
function weekMonday(dateStr){
  var d=new Date(dateStr+"T12:00:00");
  var off=(d.getDay()+6)%7; // 0 = Monday
  d.setDate(d.getDate()-off);
  return localDateStr(d);
}
// A "YYYY-MM-DD" moved by whole days, in local time (noon, so DST can't tip it).
function shiftDate(dateStr, days){
  var d=new Date(dateStr+"T12:00:00"); d.setDate(d.getDate()+days);
  return localDateStr(d);
}
function weeklyVolumes(person){
  var map={};
  state.logs.filter(function(l){return l.person===person;}).forEach(function(l){ var wk=weekMonday(l.date); map[wk]=(map[wk]||0)+logVolume(l); });
  return Object.keys(map).sort().map(function(wk){ return {week:wk, volume:map[wk]}; });
}
// relTime's short form, for a table column on a phone: "today", "5d", "3w", "4mo", "1y".
function relShort(dateStr){
  var d=daysAgo(dateStr);
  if(d<=0) return "today";
  if(d<7) return d+"d";
  if(d<56) return Math.round(d/7)+"w";
  if(d<700) return Math.round(d/30.44)+"mo";
  return Math.round(d/365.25)+"y";
}
function relTime(dateStr){
  var d=daysAgo(dateStr);
  if(d<=0) return "today";
  if(d===1) return "yesterday";
  if(d<7) return d+" days ago";
  var w=Math.round(d/7);
  if(d<56) return w+(w===1?" week":" weeks")+" ago";
  var m=Math.round(d/30.44);
  if(d<700) return m+(m===1?" month":" months")+" ago";
  var y=Math.round(d/365.25);
  return y+(y===1?" year":" years")+" ago";
}

function draftKey(){ return state.people[state.activePerson]+"|"+curSession; }
// Machine settings for one person on one exercise (see machineSettings in load).
// Only the person writes them, in the app - the coach can read them but not set
// them. Clearing keeps an empty, stamped entry so a sync can't
// bring the old text back.
function msGet(person, name){ const e=((state.machineSettings||{})[person]||{})[name]; return (e&&e.text)||""; }
function msSet(person, name, text){
  if(!person || !name) return;
  if(!state.machineSettings) state.machineSettings={};
  const by=state.machineSettings[person]||(state.machineSettings[person]={});
  by[name]={text:String(text||""), updatedAt:Date.now()};
  save(); autoSync();
}
// The exercise list the Log form works from: the session's programmed exercises
// followed by anything added for today only. Every `data-ei` on the log form
// indexes into this, not the program - so the extras get set rows, drafts,
// warm-up flags, RPE and PR medals with no special-casing anywhere else.
function logExercises(){
  const sess=progOf().sessions[curSession]||{};
  return (sess.exercises||[]).concat(formExtras[draftKey()]||[]);
}
function programExCount(){
  return (((progOf().sessions[curSession]||{}).exercises)||[]).length;
}
// Typing doesn't re-render, so nothing used to reach localStorage between the
// explicit capture points (tab/person/session switch) - a phone that discarded
// the page mid-set lost that set. Debounced so it's one write per pause, not
// one per keystroke.
let draftSaveTimer=null;
function scheduleDraftSave(){
  clearTimeout(draftSaveTimer);
  sbTyped();
  draftSaveTimer=setTimeout(()=>{ draftSaveTimer=null; captureDraft(); }, 700);
}
function flushDraftSave(){ clearTimeout(draftSaveTimer); draftSaveTimer=null; captureDraft(); }
// Last chance to keep the form: iOS discards backgrounded pages without warning,
// and pagehide/hidden is the only notice we get before it happens.
window.addEventListener("pagehide", flushDraftSave);
document.addEventListener("visibilitychange", ()=>{ if(document.visibilityState==="hidden") flushDraftSave(); });
// The date was worked out once, when the script first ran, and never again. On a
// phone the app is never actually closed - it is backgrounded - so opening it on
// Thursday showed Monday's date and Monday's session. Catch it up whenever the app comes
// back into view, and on pageshow, which is what fires when it is restored from
// the back/forward cache rather than re-rendered.
//
// Two things it deliberately will not do: move a date that was picked by hand,
// and interrupt a session in progress. autoDate is what the app last chose for
// itself, so curDate !== autoDate means a person chose it and it is not ours to
// change; an open draft means someone is mid-workout and a re-render under them
// would be worse than a stale date.
let autoDate = curDate;
function catchUpDate(){
  const today=localDateStr();
  if(today===autoDate) return;
  if(curDate!==autoDate) { autoDate=today; return; }
  if(formDrafts[draftKey()]) return;
  autoDate=curDate=today;
  const sk=sessionForDate(curDate);
  if(sk) curSession=sk;
  renderView();
}
document.addEventListener("visibilitychange", ()=>{ if(document.visibilityState==="visible") catchUpDate(); });
window.addEventListener("pageshow", catchUpDate);
// iPhone standalone can leave the page shifted after the keyboard closes, so the fixed bars (tabs,
// sets done, rest) float mid-screen. A one pixel scroll and back makes it lay the bars out again.
let reanchorTimer=null, reanchoredAt=0;
function reanchorBars(){
  if(Date.now()-reanchoredAt<600) return;
  clearTimeout(reanchorTimer);
  reanchorTimer=setTimeout(function(){
    const el=document.activeElement;
    if(el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return;
    const x=window.scrollX, y=window.scrollY;
    reanchoredAt=Date.now();
    window.scrollTo(x, y>0 ? y-1 : 1); window.scrollTo(x, y);
  }, 150);
}
if(window.visualViewport){ window.visualViewport.addEventListener("resize", reanchorBars); window.visualViewport.addEventListener("scroll", reanchorBars); }
document.addEventListener("focusout", reanchorBars);
// Read the live log form into formDrafts under the current person+session,
// or drop the draft if nothing has been entered. Call before any action that
// re-renders the form (person/session/date change, tab switch).
function captureDraft(){
  if(activeTab!=="log") return;
  const form=document.getElementById("exForm");
  if(!form) return;
  const entries=[]; let any=false;
  form.querySelectorAll(".ex").forEach(card=>{
    const ei=+card.dataset.ei;
    const rows=[], done=[], warm=[], rowLevels=[];
    card.querySelectorAll("tbody tr").forEach(tr=>{
      const vals=[]; let rowHas=false;
      tr.querySelectorAll('[data-c]').forEach(inp=>{ vals.push(inp.value); if(inp.value!=="") rowHas=true; });
      const dn=tr.querySelector('[data-done]').checked;
      const wu=tr.classList.contains("wset");
      const lv=tr.querySelector("[data-lv]");
      rows.push(vals); done.push(dn); warm.push(wu); rowLevels.push(lv ? lv.value : null);
      if(lv && lv.value!==lv.dataset.def) rowHas=true;
      if(rowHas||dn||wu) any=true;
    });
    const rpeSel=card.querySelector('[data-exrpe] button.sel');
    const rpe=rpeSel?rpeSel.dataset.d:null;
    if(rpe!=null) any=true;
    const smithEl=card.querySelector('[data-exsmith]');
    const smith=!!(smithEl&&smithEl.checked);
    if(smith) any=true;
    entries[ei]={rows,done,warm,rpe,smith,rowLevels};
    // A changed set count is worth persisting on its own, so sets you add or
    // remove survive a re-render even before anything has been typed.
    // Runs deliberately render one blank split row whatever the program says
    // (renderExForm), so compare against what was rendered, not ex.sets - or an
    // untouched cardio session counts as a draft and gets stored for nothing.
    const exDef=logExercises()[ei];
    const shownRows = exDef ? (isRunning(exDef) ? 1 : Math.max(1, exDef.sets||1)) : 0;
    if(exDef && rows.length!==shownRows) any=true;
  });
  const sel=document.querySelector("#diff button.sel");
  const difficulty=sel?+sel.dataset.d:null;
  const fb=document.getElementById("feedback");
  const feedback=fb?fb.value:"";
  if(difficulty!=null||feedback.trim()!=="") any=true;
  const key=draftKey();
  if(any) formDrafts[key]={entries,difficulty,feedback}; else delete formDrafts[key];
  saveDrafts();
}
// Re-apply a saved draft onto the freshly-rendered form. Returns true if one
// was restored. Runs after the form is wired so added rows get their handlers.
function restoreDraft(){
  const draft=formDrafts[draftKey()];
  if(!draft) return false;
  const exs=logExercises();
  document.querySelectorAll("#exForm .ex").forEach(card=>{
    const ei=+card.dataset.ei;
    const d=draft.entries[ei]; if(!d) return;
    const ex=exs[ei]; if(!ex) return;
    const tb=card.querySelector("tbody");
    const best=cardBestWeight(ex);
    while(tb.rows.length<d.rows.length){
      tb.insertAdjacentHTML("beforeend", setRowHtml(tb.rows.length+1, ex, "-"));
      wireSetRow(tb.rows[tb.rows.length-1], ex, best);
    }
    // ...and drop extras, so sets you removed stay removed across a re-render
    // (leaving/returning to the tab used to add them straight back).
    while(tb.rows.length>d.rows.length && tb.rows.length>1) tb.deleteRow(tb.rows.length-1);
    d.rows.forEach((r,i)=>{
      const tr=tb.rows[i]; if(!tr) return;
      const inputs=tr.querySelectorAll('[data-c]');
      (r||[]).forEach((v,ci)=>{ if(inputs[ci]) inputs[ci].value=v; });
      const lv=tr.querySelector("[data-lv]"), saved=(d.rowLevels||[])[i];
      if(lv && ex.levels.indexOf(saved)>=0) lv.value=saved;
      if(isRunning(ex)) updatePace(tr, ex);
      if(d.warm && d.warm[i]){
        tr.classList.add("wset");
        const sn=tr.querySelector("[data-setno]"); if(sn) sn.textContent="W";
        paintTargetPh(tr);
      }
      if(d.done[i]){
        const cb=tr.querySelector('[data-done]');
        cb.checked=true; tr.classList.add("done");
        updateSetMedal(tr, ex, best);
      }
    });
    if(d.rpe!=null){
      const b=card.querySelector('[data-exrpe] button[data-d="'+d.rpe+'"]');
      if(b) b.classList.add("sel");
    }
    if(d.smith){ const sm=card.querySelector('[data-exsmith]'); if(sm) sm.checked=true; }
  });
  if(draft.difficulty!=null){
    const b=document.querySelector('#diff button[data-d="'+draft.difficulty+'"]');
    if(b) b.classList.add("sel");
  }
  if(draft.feedback){ const f=document.getElementById("feedback"); if(f) f.value=draft.feedback; }
  return true;
}

function getTimer(){ return sessionTimers[draftKey()] || {elapsedSec:0, running:false, lastStart:0}; }
function timerElapsed(t){ return Math.floor(t.elapsedSec + (t.running ? (Date.now()-t.lastStart)/1000 : 0)); }
function fmtDuration(sec){
  sec=Math.max(0,Math.floor(sec));
  const h=Math.floor(sec/3600), m=Math.floor((sec%3600)/60), s=sec%60;
  const two=n=>(n<10?"0":"")+n;
  return h>0 ? h+":"+two(m)+":"+two(s) : m+":"+two(s);
}
function startTimer(){
  const key=draftKey();
  const t=sessionTimers[key] || {elapsedSec:0, running:false, lastStart:0};
  if(!t.running){ t.running=true; t.lastStart=Date.now(); sessionTimers[key]=t; }
  saveDrafts();
  ensureTimerTick(); updateTimerUI();
}
function pauseTimer(){
  const t=sessionTimers[draftKey()]; if(!t||!t.running) return;
  t.elapsedSec += (Date.now()-t.lastStart)/1000; t.running=false;
  saveDrafts();
  updateTimerUI();
}
function toggleTimer(){ const t=sessionTimers[draftKey()]; if(t&&t.running) pauseTimer(); else startTimer(); }

// Rest stopwatch: how long since the last set was ticked done. Counts UP - there
// is no target to count down to, since what you rest is a judgement, not a
// prescription. It is a glance between sets, not a record, so it is kept only in this
// device's drafts (so a backgrounded app that the phone discards still has it) and never
// in the session or the sync.
// Keyed per person+session, exactly as formDrafts / sessionTimers / formExtras
// are. Two people share one phone and swap the toggle between sets, so a single
// global showed the other person your rest, still counting, the moment you handed
// over the phone. Both rests now run at once and the bar shows whoever is selected -
// the other's is untouched while you're on yours, and yours is still right when you
// come back. Start time is wall-clock, so a rest is correct however long the
// phone spent showing the other person.
// Each entry is {t: when the set was ticked, target: that exercise's suggested
// rest in seconds, or 0}. The bar keeps counting past the target - it changes
// colour rather than stopping.
let restInterval = null;
// The rest an exercise asks for: its own, else 3:00 for a big lift and 1:30 for
// anything else (27 Nov). Without one the bar had nothing to fill to.
const BIG_LIFT_REST_SEC=180, OTHER_REST_SEC=90, REST_RING_INSET=5;
const BIG_LIFT=/squat|deadlift|bench|press|row|pull-?up|chin-?up/i, NOT_BIG_LIFT=/calf|raise/i;
function restFor(ex){
  return +ex.restSec || (BIG_LIFT.test(ex.name) && !NOT_BIG_LIFT.test(ex.name) ? BIG_LIFT_REST_SEC : OTHER_REST_SEC);
}
function noteTick(name){
  const m=exTicks[draftKey()]||(exTicks[draftKey()]={}), t=Date.now();
  m[name]=m[name] ? [m[name][0], t] : [t, t];
}
function startRest(targetSec){ restStarts[draftKey()] = {t:Date.now(), target:+targetSec||0, buzzed:false}; saveDrafts(); updateRestUI(); }
function stopRest(){ delete restStarts[draftKey()]; saveDrafts(); updateRestUI(); }
// Called from renderView, so every tab switch and every person switch lands the
// bar on the right rest - or hides it - without each caller having to remember.
function updateRestUI(){
  const bar = document.getElementById("restBar");
  if(!bar) return;
  const r = activeTab === "log" ? restStarts[draftKey()] : null;
  bar.hidden = !r;
  if(!r){
    if(restInterval){ clearInterval(restInterval); restInterval = null; }
    return;
  }
  const sec = (Date.now() - r.t) / 1000;
  document.getElementById("restTime").textContent = fmtDuration(sec);
  document.getElementById("restTarget").textContent = r.target ? " / "+fmtMmSs(r.target) : "";
  const done = !!r.target && sec >= r.target;
  bar.classList.toggle("over", done);
  // The border fills round the pill as the rest goes on, full at the target (16 Nov).
  // Drawn a little inside the edge, so it reads against the pill on both sides.
  const w=Math.max(0, bar.offsetWidth-2*REST_RING_INSET), h=Math.max(0, bar.offsetHeight-2*REST_RING_INSET);
  bar.querySelectorAll(".rest-ring rect").forEach(rc=>{
    [["x",REST_RING_INSET],["y",REST_RING_INSET],["width",w],["height",h],["rx",h/2],["ry",h/2]].forEach(([k,v])=>rc.setAttribute(k, v));
  });
  bar.querySelector(".rest-ring .fill").style.strokeDasharray=(r.target ? Math.min(100, 100*sec/r.target) : 0)+" 100";
  // One short buzz as the time comes up, where the phone allows it (Android does;
  // iPhone web apps can't vibrate).
  if(done && !r.buzzed){ r.buzzed = true; try{ if(navigator.vibrate) navigator.vibrate(180); }catch(e){} }
  if(!restInterval) restInterval = setInterval(updateRestUI, 1000);
}
// Per-set hold stopwatches, keyed like restStarts plus exercise and row, so one
// person's hold keeps running while the other logs. Memory only. An entry is
// {t: start} while running, or {held: seconds} once stopped without auto-fill.
// The grace is a lead-in: it shows as a negative count and is not part of the hold.
// Stopping never starts the rest timer - the set can be ticked without the tick event.
let holdStarts = {}, holdInterval = null;
function holdKey(tr){ return draftKey()+"|"+tr.closest(".ex").dataset.ei+"|"+tr.sectionRowIndex; }
function holdHeld(ex, h){ return (Date.now()-h.t)/1000 - ((ex.timed||{}).graceSec||0); }
function paintHold(tr, ex){
  const btn=tr.querySelector("[data-sw]"); if(!btn) return;
  const h=holdStarts[holdKey(tr)], t=ex.timed||{};
  btn.classList.remove("running","grace","over");
  if(!h){ btn.innerHTML=ico("timer"); return; }
  if(h.held!=null){ btn.textContent=fmtMmSs(h.held); return; }
  const held=holdHeld(ex, h);
  btn.classList.add("running");
  if(held<0){ btn.classList.add("grace"); btn.textContent="-"+fmtMmSs(Math.ceil(-held)); return; }
  if(!(t.countDown && t.holdSec)){ btn.textContent=fmtMmSs(Math.floor(held)); return; }
  const left=t.holdSec-held;
  btn.classList.toggle("over", left<0);
  btn.textContent=(left<0?"+":"")+fmtMmSs(left<0?Math.floor(-left):Math.ceil(left));
}
function tickHolds(){
  const exs=logExercises();
  document.querySelectorAll("#exForm [data-sw]").forEach(b=>{ const tr=b.closest("tr"); paintHold(tr, exs[+tr.closest(".ex").dataset.ei]); });
  if(!Object.values(holdStarts).some(h=>h.t)){ clearInterval(holdInterval); holdInterval=null; }
}
function toggleHold(tr, ex, best){
  const key=holdKey(tr), h=holdStarts[key];
  if(!h || h.held!=null){
    holdStarts[key]={t:Date.now()};
    startTimerIfIdle();
    if(!holdInterval) holdInterval=setInterval(tickHolds, 250);
  } else {
    const held=Math.max(0, Math.round(holdHeld(ex, h)));
    delete holdStarts[key];
    if(held && (ex.timed||{}).autoFill){
      tr.querySelector('[data-c="1"]').value=held;
      tr.querySelector("[data-done]").checked=true;
      tr.classList.add("done");
      updateSetMedal(tr, ex, best);
      scheduleDraftSave();
    } else if(held) holdStarts[key]={held};
  }
  paintHold(tr, ex);
}
function resetTimer(){ delete sessionTimers[draftKey()]; saveDrafts(); updateTimerUI(); }
// Auto-start on the first bit of data entered, but never fight a deliberate
// pause: only starts when no timer has ever been created for this key.
function startTimerIfIdle(){ if(!sessionTimers[draftKey()]) startTimer(); }
function ensureTimerTick(){
  if(timerInterval) return;
  timerInterval=setInterval(()=>{
    const t=sessionTimers[draftKey()];
    if(!document.getElementById("timerDisplay") || !t || !t.running){
      clearInterval(timerInterval); timerInterval=null; return;
    }
    updateTimerUI();
  },1000);
}
function updateTimerUI(){
  if(activeTab==="log") updateHeader();
  const el=document.getElementById("timerDisplay"); if(!el) return;
  const t=getTimer();
  el.textContent=fmtDuration(timerElapsed(t));
  el.classList.toggle("running", t.running);
  updateTimeBar();
  const btn=document.getElementById("timerToggle");
  if(btn) btn.textContent = t.running ? "Pause" : (t.elapsedSec>0 ? "Resume" : "Start");
}

// Has anyone ever coached this install? Used to keep coaching-specific copy off
// the screen of someone who has no coach - the features are all opt-in and
// laptop-side, so a plain local install should never be told about plumbing it
// hasn't got.
// Has this install ever had a Garmin activity linked, or zones pulled? Same idea
// as hasCoaching: don't describe kit they haven't got.
function hasGarmin(){
  if(Object.keys(state.hrZones||{}).length) return true;
  return state.logs.some(l=>l && (l.garminActivityId || l.garminWanted || l.garmin));
}
function hasCoaching(){
  const c=state.coaching||{};
  return Object.keys(c).some(k=>{
    const e=c[k]||{};
    return e.overall || e.fiveK || e.nextCardio || e.sessionSwap
      || Object.keys(e.bySession||{}).length || Object.keys(e.byExercise||{}).length;
  });
}
// Line icons (design v3): stroke-only paths drawn in currentColor, styled by
// svg.ico in css/styles.css. Used in place of emoji in the UI.
const ICONS={
  chat:'<path d="M20.5 11.5a8 8 0 0 1-11.8 7L4 20l1.5-4.4a8 8 0 1 1 15-4.1z"/>',
  flame:'<path d="M12 3c1 3.5 5 5.5 5 10a5 5 0 0 1-10 0c0-2.5 1.5-3.6 2-5.6.9 1.2 1.6 1.9 2.6 2.1C11.6 7 11 5 12 3z"/>',
  snow:'<path d="M12 3v18M4.2 7.5l15.6 9M4.2 16.5l15.6-9"/>',
  flag:'<path d="M5 21V4h11l-2 4 2 4H5"/>',
  watch:'<rect x="6" y="6" width="12" height="12" rx="3"/><path d="M9 6V3h6v3M9 18v3h6v-3M12 9.5V12l1.5 1.5"/>',
  target:'<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r=".6"/>',
  sliders:'<path d="M5 20v-6M5 10V4M12 20v-8M12 8V4M19 20v-4M19 12V4M3 14h4M10 8h4M17 16h4"/>',
  calendar:'<rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M3.5 10h17M8 3v4M16 3v4"/>',
  clock:'<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  wrench:'<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9a6 6 0 0 1 7.9-7.9z"/>',
  swap:'<path d="M7 4 3 8l4 4M3 8h14M17 12l4 4-4 4M21 16H7"/>',
  upload:'<path d="M12 16V4M7 9l5-5 5 5M4 20h16"/>',
  plus:'<path d="M12 5v14M5 12h14"/>',
  run:'<path d="M3 12h4l3-7 4 14 3-7h4"/>',
  timer:'<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 1.5M10 2.5h4"/>',
  bolt:'<path d="M13 2.5 4.5 14H11l-1 7.5L18.5 10H12l1-7.5z"/>',
  heart:'<path d="M12 20s-7.5-4.6-7.5-10A4.3 4.3 0 0 1 12 7.3 4.3 4.3 0 0 1 19.5 10c0 5.4-7.5 10-7.5 10z"/>',
  moon:'<path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/>',
  dumbbell:'<path d="M6.5 6.5v11M17.5 6.5v11M3.5 9v6M20.5 9v6M6.5 12h11"/>',
  trend:'<path d="m4.5 16 5-5 3.5 3.5 6.5-7"/><path d="M15 7.5h4.5V12"/>',
  check:'<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  home:'<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V20h5v-6h4v6h5V9.5"/>',
  back:'<path d="m15 6-6 6 6 6"/>',
  chevron:'<path d="m9 6 6 6-6 6"/>',
  info:'<circle cx="12" cy="12" r="8.5"/><path d="M12 11v5M12 8h.01"/>',
  down:'<path d="m6 9 6 6 6-6"/>',
  up:'<path d="m6 15 6-6 6 6"/>',
  x:'<path d="M6 6l12 12M18 6 6 18"/>',
  starf:'<path fill="currentColor" d="m12 3.5 2.6 5.4 5.9.8-4.3 4.1 1 5.9L12 17l-5.2 2.7 1-5.9L3.5 9.7l5.9-.8z"/>',
  send:'<path d="M21 3 10 14M21 3l-7 18-4-7-7-4z"/>',
  more:'<circle cx="5" cy="12" r="1.4" fill="currentColor"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/><circle cx="19" cy="12" r="1.4" fill="currentColor"/>',
  grip:'<circle cx="9" cy="6" r="1.4" fill="currentColor"/><circle cx="15" cy="6" r="1.4" fill="currentColor"/><circle cx="9" cy="12" r="1.4" fill="currentColor"/><circle cx="15" cy="12" r="1.4" fill="currentColor"/><circle cx="9" cy="18" r="1.4" fill="currentColor"/><circle cx="15" cy="18" r="1.4" fill="currentColor"/>',
  trash:'<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/>',
  copy:'<rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6.5A2.5 2.5 0 0 0 13.5 4h-7A2.5 2.5 0 0 0 4 6.5v7A2.5 2.5 0 0 0 6.5 16H8"/>',
  note:'<path d="M6 3.5h9l4 4V20.5H6z"/><path d="M9 11h7M9 15h7"/>',
  lock:'<rect x="5" y="11" width="14" height="9.5" rx="2.5"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  user:'<circle cx="12" cy="8" r="4"/><path d="M4.5 20.5a7.5 7.5 0 0 1 15 0"/>'
};
// The gold PR badge (design v3), in place of the old medal emoji.
const PR_BADGE='<span class="pr-badge">PR</span>';
function ico(name){ return '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">'+(ICONS[name]||"")+'</svg>'; }
// A card holding a pre-escaped note, and its collapsed (details) form.
function noteCard(icon, title, bodyHtml, cls, after){
  return '<div class="card'+(cls?' '+cls:'')+'"><div class="sec-title">'+ico(icon)+title+'</div>'
    + '<div style="white-space:pre-wrap">'+bodyHtml+'</div>'+(after||"")+'</div>';
}
function foldCard(cls, icon, title, text){
  return '<details class="card '+cls+'"><summary class="sec-title">'+ico(icon)+title+'</summary>'
    + '<div style="white-space:pre-wrap;margin-top:9px">'+esc(text)+'</div></details>';
}
// The 1-10 effort picker: its buttons, and the wiring that keeps one selected.
function diffButtonsHtml(typed){
  return [1,2,3,4,5,6,7,8,9,10].map(n=>'<button '+(typed?'type="button" ':'')+'data-d="'+n+'">'+n+'</button>').join("");
}
// Opens or closes a collapsible block and mirrors the state on its button; returns whether it opened.
function toggleFold(wrap, btn, onOpen, onClose){
  const opening=wrap.hasAttribute("hidden");
  if(opening){ wrap.removeAttribute("hidden"); onOpen(); } else { wrap.setAttribute("hidden",""); if(onClose) onClose(); }
  btn.setAttribute("aria-expanded", opening?"true":"false");
  return opening;
}
// With `clearable`, tapping the selected button again clears the choice.
function wireSingleSelect(box, clearable){
  box.querySelectorAll("button").forEach(b=>b.onclick=()=>{
    const clear=clearable && b.classList.contains("sel");
    box.querySelectorAll("button").forEach(x=>x.classList.remove("sel"));
    if(!clear) b.classList.add("sel");
  });
}
// Column header / placeholder text in the set table, where every pixel of a 375px
// phone is spoken for: "Weight (kg)" reads "kg", "Distance (km)" reads "km" and
// "Time (mm:ss)" reads "Time". The column's real name is unchanged everywhere else.
function colLabel(c){
  if(/weight/i.test(c)) return "kg";
  const m=/^(?:distance|height)\s*\((.+)\)$/i.exec(c); if(m) return m[1];
  return String(c).replace(/\s*\(mm:ss\)$/i,"");
}

// Swapping person can leave you pointed at the other one's run session. Move to
// the COUNTERPART - what this person does in that same slot - rather than to
// whatever today's session is. They train together and swap names constantly, so
// standing at one person's run and tapping the other used to land on a
// different workout entirely.
// Same day, preferring a session that's theirs, then any they can log that day.
// Called from renderView, so Home's Selected session card follows the active
// person too - it used to show the other person's session.
function followActivePerson(){
  const p = state.people[state.activePerson];
  if(!ownsSession(curSession, p)){
    const days=daysOf(progOf().sessions[curSession]||{});
    const sameDay=myKeys().filter(k=>daysOf(progOf().sessions[k]||{}).some(d=>days.indexOf(d)>=0));
    curSession = sameDay.find(k=>(progOf().sessions[k]||{}).person)
      || sameDay[0] || sessionForDate(curDate) || myKeys()[0] || curSession;
  }
}
function renderLog(){
  const p = state.people[state.activePerson];
  clearCaches();
  followActivePerson();
  const sess = progOf().sessions[curSession];
  const prev = latestLog(p, curSession);
  const coach = coachOf(p);
  // Programmed exercises plus anything added for today only.
  const exs = logExercises();
  document.getElementById("view").innerHTML = logHeaderHtml(p, prev)
    + logCoachCardsHtml(p, sess, coach)
    + lastTimeHtml(sess, prev)
    + cardioNoteHtml(exs, sess, p)
    + sessionNotesHtml(sess)
    + '<div id="exForm">' + exerciseCardsHtml(exs, p, prev, coach) + '</div>'
    + '<button type="button" class="add-row" id="addTodayEx"><span>Machine taken? <b>'+ico("plus")+'Add exercise</b></span>'
    + '<span class="hint" style="margin:0">Just this session - your program stays as it is.</span></button>'
    + (sess.cooldownNote ? noteCard("snow", 'Cool-down', esc(sess.cooldownNote)) : "")
    + feelCardHtml();
  wireLogView(exs, sess);
  sbShowChip();
}
function logHeaderHtml(p, prev){
  const opts = myKeys().map(k=>{
    const s=progOf().sessions[k];
    return '<option value="'+k+'" '+(k===curSession?'selected':'')+'>'+esc(s.name)+' · '+esc(dayText(s))+'</option>';
  }).join("");
  const prevNote = prev
    ? "Inputs start blank. The <b>Last</b> column on each exercise is the most recent time "+esc(p)+" did <i>that movement</i>, whichever session it was in - beat it."
    : "No previous "+esc(p)+" log for this session yet. Any exercise "+esc(p)+" has done elsewhere still shows its last numbers.";

  // Who is logging is the header pill's job now, so the hint no longer says it.
  return '<div class="card">'
    + '<div class="sess-pick">'
    + '<label class="fld">Session<select id="sessionSel">'+opts+'</select></label>'
    + '<label class="fld">Date<input id="logDate" type="date" value="'+curDate+'"></label>'
    + '</div><div class="hint" style="margin-top:10px">'+prevNote+'</div></div>'
    + '<div class="card timer-card"><div class="timer-row">'
    + '<span class="timer" id="timerDisplay">0:00</span>'
    + '<button class="btn btn-ghost" id="timerToggle">Start</button>'
    + '<button class="btn btn-ghost" id="timerReset">Reset</button>'
    + '</div><div class="hint">Workout time - saved with the session.</div></div>';
}
function logCoachCardsHtml(p, sess, coach){
  if(!featOn(p, "garmin")) return "";
  let html = "";
  const sessNote = (coach.bySession && sess && coach.bySession[sess.name]) || "";
  if(sessNote){
    html += noteCard("chat", 'Coach'+(coach.updated?' &middot; '+relTime(coach.updated):""), '<b>'+esc(sess.name)+':</b> '+esc(sessNote), "coach-card");
  }

  // The coach's cardio assignment, on the session it's about - that's where you
  // read it, standing at the treadmill, rather than having to go back to Home.
  if(coach.nextCardio && sess && coach.nextCardio.session===sess.name) html += nextCardioCardHtml(p);
  // Same for a one-week swap: read it on the session it put in front of you.
  if(coach.sessionSwap && sess && coach.sessionSwap.session===sess.name) html += sessionSwapCardHtml(p);

  // What this person said is holding this session back. Their words, not the
  // coach's read of the numbers - see limiters() in mcp-coach/server.py.
  // Mid-workout the dialog is suppressed (see maybeShowChangeDialog), so say it
  // quietly here instead - the change is real and waiting, it just isn't something
  // to action with a half-filled form open.
  const pcWaiting=sess ? changesForSession(sess.name) : [];
  if(pcWaiting.length && formDrafts[draftKey()]){
    html += '<div class="card"><div class="sec-title">'+ico("chat")+'Coach change waiting</div>'
      + '<div>'+pcWaiting.map(c=>esc(describeChange(c))).join('<br>')+'</div>'
      + '<div class="hint" style="margin-top:5px">Left until this session is saved - applying it now '
      + 'would move the exercises around under what you have already typed. It is in the Program tab '
      + 'when you are done.</div></div>';
  }

  const limiter=((state.limiters&&state.limiters[p])||{})[sess?sess.name:""]||"";
  if(limiter){
    html += noteCard("flag", 'What\'s holding this back', esc(limiter), "",
      '<div class="hint" style="margin-top:5px">'+esc(possessive(p))+' own words. Your coach reads this before the numbers.</div>');
  }
  return html;
}
function cardioNoteHtml(exs, sess, p){
  const watch = hasGarmin() && featOn(p, "garmin");
  let html = "";
  // Cardio day: the run auto-fills from Garmin, so tell them to just save.
  // Unless nothing here has ever been near a watch, in which case leading with
  // "if you wear your Garmin" is telling someone about kit they haven't got -
  // the manual route is their route, so it goes first and the watch isn't
  // mentioned at all.
  if(exs.some(e=>isRunning(e))){
    html += watch
      ? '<div class="cardio-note">'+ico("watch")+'<b>Cardio day.</b> If you wear your Garmin, just <b>log &amp; save</b> - leave the run\'s row <b>empty</b> and its distance, splits, pace &amp; ♥ HR fill themselves in once it syncs. <b>Ticking its box is optional</b> - it never types anything in, so the row stays free for Garmin either way. Ticks are saved now, and they\'re what fills the done bar on your weekly muscle card. Prefer to do it yourself? Type the splits below, or <b>import</b> a file.</div>'
      : '<div class="cardio-note">'+ico("run")+'<b>Cardio day.</b> Type your distance and time below and the <b>pace works itself out</b>. One row per split if you want them, or just the total on one row. Got a watch file? <b>Import</b> a TCX/GPX from Garmin or Strava instead.</div>';
  } else if(isCardioSession(sess) && exs.some(e=>isGarminCardio(e)) && watch){
    // Interval-style cardio: the person types their own paces, so Garmin only adds
    // the measurements it alone knows (HR, zones, calories) - it never overwrites.
    // Nothing useful to say here without a watch: you just type your paces in, and
    // the columns already say that.
    html += '<div class="cardio-note">'+ico("watch")+'<b>Cardio day.</b> Fill in your paces as normal - if you wear your Garmin, it adds your <b>♥ HR, heart-rate zones and calories</b> to this session once it syncs, without touching anything you typed.</div>';
  }
  return html;
}
// The setup note without its "Step: name = kg" lines, which are for the progression rule, not for reading.
function withoutStepLines(text){
  return String(text||"").split(/\r?\n/).filter(line=>!Object.keys(parseStepLines(line)).length).join("\n").trim();
}
function sessionNotesHtml(sess){
  let html = "";
  // The session's own warm-up / cool-down notes (Program tab) bracket the
  // exercises, in the order you actually do them.
  // What to key into the treadmill before starting. First of the three blocks
  // because it is first in the order you actually do them: program the belt, start
  // the watch, warm up. Same reasoning as the recording block below - it covers the
  // whole session, is read once before you begin rather than followed during, and is
  // rewritten every time the structure changes, so it must not live inside the
  // warm-up where correcting one speed means re-sending the mobility work.
  // The watch workout is first because outdoors is the default since the term
  // reset, so this is the half they actually use; the belt is the wet-morning
  // fallback. Separate fields rather than one note with two halves: correcting a
  // heart-rate band must not mean re-sending the belt program, and the summary
  // line has to name what is actually folded underneath it.
  if(sess.garminNote){
    html += foldCard("setup-card", "target", 'Watch workout &middot; build this once', sess.garminNote);
  }
  const setup = withoutStepLines(sess.setupNote);
  if(setup){
    html += foldCard("setup-card", "sliders", 'Treadmill program &middot; '
      + (sess.garminNote ? 'if you are inside instead' : 'enter this before you start'), setup);
  }

  // How to record this session on the watch - when to start the activity, where
  // the laps go, what to report back afterwards. Its own block, above the warm-up
  // and collapsed by default: it used to be the first twenty lines of warmupNote,
  // where it pushed the actual warm-up off a phone screen at the moment you need
  // it. Collapsed rather than merely moved, because that is the half of the
  // complaint a separate section alone doesn't fix.
  if(sess.recordingNote){
    html += foldCard("rec-card", "watch", 'Recording &middot; how to record this one', sess.recordingNote);
  }

  if(sess.warmupNote){
    html += noteCard("flame", 'Warm-up', esc(sess.warmupNote));
  }
  return html;
}
function exerciseCardsHtml(exs, p, prev, coach){
  const coachFor = name => (coach.byExercise && coach.byExercise[name]) || "";
  let html = "";
  exerciseBlocks(exs).forEach(block=>{
    const cardsHtml = block.eis.map(ei=>{
      const ex=exs[ei];
      // "Last" means the most recent time you did this exercise, in any session -
      // not the last time you did this session. On a rotation where a lift shows
      // up on more than one day, the same-session number can be a week old when a
      // three-day-old one exists, and a program rewrite used to empty the column
      // altogether. When the number came from somewhere else, the card says so.
      const rec = latestEntryAnywhere(p, ex.name);
      const sameSess = prev && (prev.entries||[]).find(e=>e.name===ex.name);
      const last = rec ? rec.entry : sameSess;
      // No entry means no date: a brand-new exercise used to borrow the previous
      // log's date and render "Last · 3 weeks ago" over a column of dashes.
      const lastLog = last ? (rec ? rec.log : prev) : null;
      // Compared by KEY, not name. A session that gets renamed keeps its key, and
      // comparing names made a rewritten session announce its own old name as if
      // the numbers had come from somewhere else.
      const lastFrom = (lastLog && lastLog.sessionKey && lastLog.sessionKey!==curSession
        && lastLog.sessionName) ? lastLog.sessionName : "";
      const lastRun = (last && isRunning(ex)) ? runSummaryFromEntry(last, lastLog&&lastLog.garmin) : "";
      return renderExForm(ex,ei,last,lastLog?lastLog.date:"",lastFrom,coachFor(ex.name),lastRun);
    }).join("");
    // Grouped exercises get a wrapping .superset card; each inner .ex card is
    // otherwise unchanged, so every existing per-card system (wireExCard,
    // drafts, RPE, warm-ups) keeps working exactly as it does for a standalone
    // exercise - see Training-Data/docs/PROJECT-STATUS.md "Next up" item 6 for why.
    html += block.type==="group" ? '<div class="superset"><div class="superset-label">'+ico("swap")+'Superset</div>'+cardsHtml+'</div>' : cardsHtml;
  });
  return html;
}
function feelCardHtml(){
  return '<div class="card"><div class="sec-title">How did the session feel?</div>'
    + '<div class="row" style="margin-bottom:10px"><div class="grow">'
    + '<div class="hint" style="margin-bottom:4px">Difficulty (1 easy &middot; 10 max effort)</div>'
    + '<div class="diff diff-sm" id="diff">'+diffButtonsHtml()+'</div>'
    + '</div></div>'
    // Grows to fit (see autoGrow, wired in wireLogView): a long note used to scroll inside
    // the 64px box, so most of what you'd just written was out of sight while you
    // wrote it. The min-height keeps it looking the same when it's empty.
    + '<label class="fld">Your own notes (optional)<textarea id="feedback" style="overflow:hidden" placeholder="e.g. Right knee tight on squats. Felt strong today."></textarea></label>'
    // Only worth saying to someone who actually has a coach. On an install with
    // no coaching and no cloud sync it promised a feature that was never coming,
    // and pointed at a "sync" that isn't set up.
    + (hasCoaching() && featOn(state.people[state.activePerson], "garmin") ? '<div class="hint">Coaching notes show at the top and on each exercise after a sync.</div>' : '')
    + '</div>'
    + '<div class="row save-row">'
    + '<button class="btn btn-ghost" id="clearForm">Clear</button>'
    + '<button class="btn btn-primary grow" id="saveSession">Save session</button></div>';
}
function wireLogView(exs, sess){
  document.getElementById("sessionSel").onchange=e=>{ captureDraft(); curSession=e.target.value; renderView(); };
  document.getElementById("logDate").onchange=e=>{ captureDraft(); curDate=e.target.value; var sk=sessionForDate(curDate); if(sk) curSession=sk; renderView(); };
  wireSingleSelect(document.getElementById("diff"));
  document.getElementById("view").querySelectorAll("[data-addset]").forEach(b=>b.onclick=()=>addSetRow(b));
  document.getElementById("view").querySelectorAll("[data-delset]").forEach(b=>b.onclick=()=>{
    const tb=b.closest(".ex").querySelector("tbody");
    if(tb.rows.length>1){ tb.deleteRow(tb.rows.length-1); }
  });
  document.getElementById("exForm").querySelectorAll(".ex").forEach(card=>{
    const ex=exs[+card.dataset.ei];
    if(ex) wireExCard(card, ex);
  });
  document.getElementById("exForm").querySelectorAll("[data-delextra]").forEach(b=>b.onclick=()=>removeTodayExercise(+b.dataset.delextra));
  // Capture first: saving the dialog re-renders the form.
  document.getElementById("addTodayEx").onclick=()=>{ captureDraft(); openExDlg(curSession, null, true); };
  document.getElementById("saveSession").onclick=saveSession;
  document.getElementById("clearForm").onclick=()=>{ delete formDrafts[draftKey()]; saveDrafts(); renderView(); };
  document.getElementById("timerToggle").onclick=toggleTimer;
  document.getElementById("timerReset").onclick=resetTimer;
  const startOnEntry=()=>{ startTimerIfIdle(); scheduleDraftSave(); };
  const form=document.getElementById("exForm");
  form.addEventListener("input", startOnEntry);
  form.addEventListener("change", startOnEntry);
  const fbEl=document.getElementById("feedback");
  fbEl.addEventListener("input", ()=>{ autoGrow(fbEl); scheduleDraftSave(); });
  restoreDraft();
  autoGrow(fbEl);              // a restored draft can already be several lines long
  document.querySelectorAll("#exForm .ex").forEach(card=>{
    const ex=exs[+card.dataset.ei];
    if(ex) updateWarmup(card, ex);
  });
  updateTimerUI();
  if(getTimer().running) ensureTimerTick();
  // Last, so the form is wired and on screen before anything is put over it.
  maybeShowChangeDialog(sess);
}

// Which on-screen keyboard a column asks for. This used to be decided per
// exercise - only a lifting exercise got a keypad - so any other numeric column
// popped the full text keyboard mid-set ("lunges comes up with keyboard instead
// of numpad": its second column is Distance (m), not Reps). Decided per column
// name instead. Times (mm:ss) and free text still need real letters/colons.
function colInputMode(col){
  const c=String(col||"");
  if(/\(s\)/i.test(c)) return "numeric";
  if(/time|pace|note|comment/i.test(c)) return "";
  if(/kg|weight|height|dist|km|level|speed|incline|%/i.test(c)) return "decimal";
  if(/rep|hr|bpm|cal|min|sec|watt|rpm|cadence|count|step|round|metre|length/i.test(c)) return "numeric";
  return "";
}
// The input attributes of one column of a set row: its keyboard, and read-only for a run's pace.
function colInputAttr(ex, ci){
  const im=colInputMode(ex.cols[ci]);
  return (im ? ' inputmode="'+im+'"' : "") + (isRunning(ex) && ci===colIndex(ex,/pace/i) ? ' readonly' : "");
}
// A Last cell longer than "102.5 x 10" is text (a note from the last session) and wraps; a short one stays on one line.
const PREV_TEXT_CHARS=10;
function setRowHtml(n,ex,prevCell){
  const person=state.people[state.activePerson], pt = progTarget(person, ex), goal = repsGoal(ex);
  const goalPh = goal ? (goal.low<goal.high ? goal.low+"-"+goal.high : String(goal.high)) : "";
  let cells = hasLevels(ex) ? '<td class="lv-cell">'+levelSelectHtml(ex.levels, levelDefault(person, ex))+'</td>' : "";
  ex.cols.forEach((c,ci)=>{
    let attr = colInputAttr(ex, ci);
    const sw = isTimed(ex) && ci===1 ? '<button type="button" class="mini sw" data-sw title="Stopwatch">'+ico("timer")+'</button>' : '';
    const target = (pt ? (ci===0 ? pt.kg : ci===1 ? pt.repsPh : "") : "") || (goal && ci===goal.col ? goalPh : "");
    if(target) attr += ' data-tph="'+esc(target)+'" data-lbl="'+esc(colLabel(c))+'"';
    cells += '<td'+(sw?' class="hold-cell"':'')+'><input data-c="'+ci+'"'+attr+' value="" placeholder="'+esc(target||colLabel(c))+'">'+sw+'</td>';
  });
  // A run has no per-row Last (its splits don't line up week to week - see
  // renderExForm), so it drops the column and its three inputs get the width.
  return '<tr><td class="setno" data-setno data-n="'+n+'" title="Tap to mark as a warm-up set">'+n+'</td>'+cells
    + (!lastColumn(ex) ? '' : '<td class="prev'+(String(prevCell).length>PREV_TEXT_CHARS ? ' prev-text' : '')+'">'+prevCell+'</td>')
    + '<td class="done-cell"><input type="checkbox" data-done title="Mark set done"><span class="medal" data-medal hidden>PR</span></td></tr>';
}
// A target placeholder reads as the plain column label on a warm-up row.
function paintTargetPh(tr){
  const warm=tr.classList.contains("wset");
  tr.querySelectorAll("[data-tph]").forEach(inp=>{ inp.placeholder = warm ? inp.dataset.lbl : inp.dataset.tph; });
}
// recentNote() lived here: a "most recent for this movement in any session" line
// that only appeared when the Last column was showing something older. The Last
// column now IS the most recent occurrence anywhere, so the note could never say
// anything the table above it wasn't already saying.
// Warm-up notes may use "NN%" tokens; resolve them to kg from a reference
// weight (the top set entered so far, else last session's top set).
function warmupBase(card){
  let top=-Infinity;
  card.querySelectorAll('tbody tr [data-c="0"]').forEach(inp=>{ const w=parseFloat(inp.value); if(!isNaN(w)&&w>top) top=w; });
  if(top===-Infinity){ const lt=parseFloat(card.dataset.lasttop); if(!isNaN(lt)) top=lt; }
  return top>-Infinity ? top : null;
}
function computeWarmupText(warmup, base){
  // Once a reference weight is known, show the resolved kg in place of the
  // "NN%" token (e.g. "40%x8" -> "40kg x8"); before then, keep the raw %.
  return warmup.replace(/(\d+(?:\.\d+)?)\s*%/g, function(m,pct){
    if(base==null) return m;
    var kg=Math.round((base*parseFloat(pct)/100)/2.5)*2.5;
    return kg+"kg";
  });
}
function updateWarmup(card, ex){
  if(!ex.warmup || ex.warmup.indexOf("%")<0) return;
  const span=card.querySelector("[data-warmup]"); if(!span) return;
  span.textContent=computeWarmupText(ex.warmup, warmupBase(card));
}
function renderExForm(ex,ei,last,prevDate,lastFrom,coach,lastRun){
  const running = isRunning(ex);
  // Set count comes from the program only (it used to be max(program, last log),
  // which permanently inflated it). A run left at sets=1 therefore gets the
  // single blank split row it always had, and the watch or the importer fills
  // the real splits in. A run PRESCRIBED as reps - "6 x 400m" - sets sets=6 and
  // gets a row per rep to type into, which is what makes a fade visible rep by
  // rep. Blank rows are dropped on save either way, so an untouched rep table
  // still leaves the entry for Garmin to fill.
  const rows = Math.max(1, ex.sets||1);
  let body="";
  for(let i=0;i<rows;i++){
    // Per-set "Last" only makes sense for lifting; a run's km-by-km splits don't
    // line up session to session, so runs show a single "Last run" line instead.
    const r = !running && last && last.rows[i] ? last.rows[i] : null;
    body += setRowHtml(i+1, ex, r?esc(entryRowPlain(last, i)):"-");
  }
  let lastTop=-Infinity;
  if(last && isLifting(ex)) last.rows.forEach(r=>{ const w=parseFloat(r[0]); if(!isNaN(w)&&w>lastTop) lastTop=w; });
  const lastTopAttr = lastTop>-Infinity ? ' data-lasttop="'+lastTop+'"' : '';
  const warmupHtml = ex.warmup
    ? '<div class="warmup">Warm-up: <span data-warmup>'+esc(computeWarmupText(ex.warmup, lastTop>-Infinity?lastTop:null))+'</span></div>'
    : "";
  const person=state.people[state.activePerson];
  const setting=msGet(person, ex.name), prog=progTarget(person, ex);
  return '<div class="card ex'+(ex.todayOnly?" ex-today":"")+'" data-ei="'+ei+'" data-name="'+esc(ex.name)+'"'+lastTopAttr+'>'
    + '<div class="ex-head"><div class="ex-name">'+esc(ex.name)
      + '<button type="button" class="wrench'+(setting?' has':'')+'" data-exnotes-toggle aria-expanded="false" title="Machine settings">'+ico("wrench")+'</button>'
      + (ex.todayOnly?'<span class="pill today-pill">Today only</span>':'')
      + '</div><div class="ex-meta num">'+esc(ex.target)+(ex.restSec?' · rest '+fmtMmSs(ex.restSec):'')
      + (prog && prog.flag ? ' <span class="prog-flag" data-f="'+(prog.flag==="Stalled"?"stalled":"step")+'">'+esc(prog.flag)+'</span>' : '')
      + (ex.todayOnly?' <button type="button" class="mini" data-delextra="'+ei+'" title="Remove from today">&#10005;</button>':'')
      + '</div></div>'
    + warmupHtml
    + (running && lastRun ? '<div class="recent">'+ico("run")+'Last run: <b>'+esc(lastRun)+'</b></div>' : "")
    + (hasLevels(ex) && last ? '<div class="recent">'+ico("clock")+'Last'+(prevDate?' · '+relShort(prevDate):'')+': <b>'+esc(levelsLastText(last, ex.levels[0]))+'</b></div>' : "")
    + (prog && prog.level ? '<div class="recent">'+ico("target")+'Aim for <b>'+esc(prog.level)+'</b>'+(prog.top?', '+esc(prog.top)+' reps on every set':'')+'</div>' : "")
    // Saved machine settings read out in place - no point hiding the seat height
    // behind a tap when you're stood at the machine. The 🔧 still opens the
    // editor (which replaces this line while it's open).
    + '<div class="notes" data-exnotes-view'+(setting?'':' hidden')+'>'+ico("wrench")+'<span>'+esc(setting)+'</span></div>'
    + '<div class="notes-wrap" data-notes-wrap hidden>'
      + '<textarea class="notes" data-exnotes rows="2" placeholder="Your seat height, pins, machine settings…">'+esc(setting)+'</textarea>'
      + (isLifting(ex) && !isTimed(ex) ? '<label class="prog-use"><input type="checkbox" data-exprog'+(progExOn(person, ex.name)?' checked':'')+'>'
          + '<span>Use the progression rule here</span></label>' : '')
      + '</div>'
    + (coach || (prog && prog.coachLine) ? '<div class="coach">'+ico("chat")+'<div>'
        + esc((prog ? prog.coachLine : "")+(prog && prog.coachLine && coach ? "\n" : "")+coach)+'</div></div>' : "")
    + (lastFrom?'<div class="recent">'+ico("clock")+'<b>Last</b> is from <b>'+esc(lastFrom)+'</b>, not this session</div>':"")
    + '<div class="sets-wrap"><table class="sets"><thead><tr><th class="setno-h">Set</th>'+(hasLevels(ex) ? '<th>Level</th>' : '')+ex.cols.map(c=>'<th>'+esc(colLabel(c))+'</th>').join("")
    + (!lastColumn(ex) ? '' : '<th class="prev" title="'+esc(prevDate)+(lastFrom?' · '+esc(lastFrom):"")+'">Last'+(prevDate?' · '+relShort(prevDate):"")+'</th>')
    + '<th class="done-cell">&#10003;</th></tr></thead><tbody>'+body+'</tbody></table></div>'
    // RPE isn't a lifting-only idea - a treadmill interval session has an
    // effort level just as much as a set of squats does, and so does a set of
    // loaded lunges measured in metres. See ratesRpe: everything except the
    // Min/Notes warm-up and cool-down rows.
    + (ratesRpe(ex) ? '<div class="rpe"><div class="rpe-lbl">RPE</div><div class="diff diff-sm" data-exrpe>'
        + diffButtonsHtml(true)
        + '</div></div>' : '')
    // Smith tick and the set buttons share one row (design v3).
    + '<div class="row ex-foot">'
    + (usesSmith(ex) ? '<label class="smith-tick"><input type="checkbox" data-exsmith>'
        + '<span class="hint" style="margin:0">On the Smith machine</span></label>' : '')
    + '<span class="row actions" style="margin-left:auto"><button class="mini" data-addset>+ set</button>'
    + '<button class="mini" data-delset>- set</button>'
    + (isRunning(ex) && featOn(person, "garmin")?'<button class="mini" data-runimport title="Import a TCX/GPX file">'+ico("upload")+'Import run</button><input type="file" data-runfile accept=".tcx,.gpx,.xml" style="display:none">':'')
    + '</span></div></div>';
}
// Drop a today-only exercise again (added by mistake, or the machine freed up).
// The draft's entries are indexed by the same `ei` space, so they have to shift
// with it or every card after this one would show the wrong sets back.
function removeTodayExercise(ei){
  captureDraft();
  const key=draftKey();
  const arr=formExtras[key]||[];
  const idx=ei-programExCount();
  if(idx<0 || idx>=arr.length) return;
  const name=arr[idx].name;
  arr.splice(idx,1);
  if(!arr.length) delete formExtras[key];
  const d=formDrafts[key];
  if(d && Array.isArray(d.entries)) d.entries.splice(ei,1);
  saveDrafts(); renderView(); toast("Removed "+name+" from today");
}
function addSetRow(btn){
  const card=btn.closest(".ex"); const ei=+card.dataset.ei;
  const ex=logExercises()[ei];
  const tb=card.querySelector("tbody");
  tb.insertAdjacentHTML("beforeend", setRowHtml(tb.rows.length+1, ex, "-"));
  const tr=tb.rows[tb.rows.length-1];
  wireSetRow(tr, ex, cardBestWeight(ex));
  const levelAbove=tr.previousElementSibling && tr.previousElementSibling.querySelector("[data-lv]");
  if(levelAbove) tr.querySelector("[data-lv]").value=levelAbove.value;
  if(isLifting(ex)){
    const firstWeight=tb.rows[0].querySelector('[data-c="0"]');
    const w=tr.querySelector('[data-c="0"]');
    if(firstWeight && firstWeight.value && w && !w.value) w.value=firstWeight.value;
  }
}

// Best saved weight is only recomputed once per card render/added row, not
// per keystroke - it can't change until the session is saved.
function cardBestWeight(ex){
  return isLifting(ex) ? bestWeightSoFar(state.people[state.activePerson], ex.name) : -Infinity;
}
// A ticked set earns the medal only when it beats the saved best and every ticked work set above it,
// so a new top weight is badged once, on the set that reached it. Warm-up sets never earn one.
function paintSetMedal(tr, ex, best){
  const medal=tr.querySelector("[data-medal]");
  if(!medal) return;
  const person=state.people[state.activePerson], typed=tr.querySelector('[data-c="0"]').value;
  const above=Array.from(tr.parentNode.rows).slice(0, tr.sectionRowIndex)
    .filter(r=>r.querySelector("[data-done]").checked && !r.classList.contains("wset"));
  const aboveVals=col=>above.map(r=>r.querySelector('[data-c="'+col+'"]').value);
  let pr;
  if(isTimed(ex)){
    const weight=holdWeight(typed), saved=holdBestSoFar(person, ex.name, weight);
    const held=aboveVals(1).filter((v,i)=>holdWeight(aboveVals(0)[i])===weight).map(parseRest);
    pr = saved>0 && parseRest(tr.querySelector('[data-c="1"]').value)>Math.max.apply(null, [saved].concat(held));
  } else {
    const w=setLoad(ex, typed, person, curDate);
    pr = isLifting(ex) && !isNaN(w) && best>-Infinity
      && w>Math.max.apply(null, [best].concat(aboveVals(0).map(v=>setLoad(ex, v, person, curDate)).filter(v=>!isNaN(v))));
  }
  medal.hidden = !(pr && tr.querySelector("[data-done]").checked && !tr.classList.contains("wset"));
  tr.classList.toggle("pr", !medal.hidden);
}
// Repaints this set and the ticked ones below it, whose medal depends on it.
function updateSetMedal(tr, ex, best){
  Array.from(tr.parentNode.rows).slice(tr.sectionRowIndex).forEach(r=>paintSetMedal(r, ex, best));
}
function wireSetRow(tr, ex, best){
  const cb=tr.querySelector("[data-done]");
  const weightInput=tr.querySelector('[data-c="0"]');
  const repsInput=tr.querySelector('[data-c="1"]');
  if(!cb) return;
  cb.addEventListener("change", ()=>{
    tr.classList.toggle("done", cb.checked);
    if(cb.checked){
      // A set ticked with no weight takes the target's weight, whatever is in the reps. One with no
      // reps takes the target's top rep when its weight is blank too or already at the target (typed,
      // or mirrored from the set above).
      const pt = weightInput && repsInput && !tr.classList.contains("wset")
        ? progTarget(state.people[state.activePerson], ex) : null;
      if(pt && pt.top){
        const blankKg=!weightInput.value.trim();
        const fillReps=!repsInput.value.trim() && (blankKg || parseFloat(weightInput.value)===+pt.kg);
        if(blankKg) weightInput.value=pt.kg;
        if(fillReps) repsInput.value=pt.top;
        if(blankKg) weightInput.dispatchEvent(new Event("input", {bubbles:true}));
      }
      const goal=repsGoal(ex), goalInput=goal && tr.querySelector('[data-c="'+goal.col+'"]');
      if(goalInput && !goalInput.value.trim()) goalInput.value=goal.high;
      updateSetMedal(tr, ex, best);
      // Any tick restarts it, on any exercise, so it always reads "since the
      // last set you finished" rather than since the first one.
      noteTick(ex.name);
      startRest(restFor(ex));
    } else {
      updateSetMedal(tr, ex, best);
      stopRest();  // unticking is an undo, so the rest it started goes too
    }
  });
  const medalInputs = isTimed(ex) ? tr.querySelectorAll('[data-c]') : [weightInput].filter(Boolean);
  medalInputs.forEach(inp=>inp.addEventListener("input", ()=>{ if(cb.checked) updateSetMedal(tr, ex, best); }));
  const swBtn=tr.querySelector("[data-sw]");
  if(swBtn){ swBtn.onclick=()=>toggleHold(tr, ex, best); paintHold(tr, ex); }
  if(isRunning(ex)){
    const upd=()=>updatePace(tr, ex);
    tr.querySelectorAll('[data-c]').forEach(inp=>inp.addEventListener("input", upd));
  }
  const setno=tr.querySelector("[data-setno]");
  if(setno) setno.addEventListener("click", ()=>{
    const wu=tr.classList.toggle("wset");
    setno.textContent = wu ? "W" : setno.dataset.n;
    paintTargetPh(tr);
    updateSetMedal(tr, ex, best); // warm-up rows show no medal
  });
}
function wireMachineSettings(card, ex){
  // Machine settings are editable mid-session and are the SELECTED person's own
  // (msGet/msSet), so they stick for next time and never touch the other person's.
  // `who` is fixed when the card is wired: a person switch re-renders the form.
  // Saved on blur rather than per keystroke; msSet syncs so the other phone gets it.
  const who=state.people[state.activePerson];
  const notesEl=card.querySelector("[data-exnotes]");
  const notesWrap=card.querySelector("[data-notes-wrap]");
  const notesBtn=card.querySelector("[data-exnotes-toggle]");
  const notesView=card.querySelector("[data-exnotes-view]");
  // The read-out line and the editor are the same information, so only one of
  // them is on screen at a time.
  const showView=()=>{
    if(!notesView) return;
    const cur=msGet(who, ex.name);
    notesView.innerHTML=ico("wrench")+'<span>'+esc(cur)+'</span>';
    if(cur) notesView.removeAttribute("hidden"); else notesView.setAttribute("hidden","");
  };
  if(notesBtn && notesWrap){
    notesBtn.onclick=()=>{
      toggleFold(notesWrap, notesBtn, ()=>{
        if(notesView) notesView.setAttribute("hidden","");
        if(notesEl){ autoGrow(notesEl); notesEl.focus(); }
      }, showView);
    };
  }
  const progBox=card.querySelector("[data-exprog]");
  if(progBox) progBox.addEventListener("change", ()=>{
    progSet(who, ex.name, progBox.checked);
    captureDraft(); renderView();
    toast("Progression rule "+(progBox.checked?"on":"off")+" for "+ex.name);
  });
  if(notesEl){
    notesEl.addEventListener("input", ()=>autoGrow(notesEl));
    notesEl.addEventListener("change", ()=>{
      const v=notesEl.value.trim();
      if(v===msGet(who, ex.name)) return;
      msSet(who, ex.name, v);
      if(notesBtn) notesBtn.classList.toggle("has", !!v); // wrench stays lit when settings are saved
      toast("Machine settings saved");
    });
  }
}
function wireExCard(card, ex){
  const tbody=card.querySelector("tbody");
  const best=cardBestWeight(ex);
  Array.from(tbody.rows).forEach(tr=>wireSetRow(tr, ex, best));
  const rpePicker=card.querySelector("[data-exrpe]");
  if(rpePicker) wireSingleSelect(rpePicker);
  const firstWeight = tbody.rows[0] && tbody.rows[0].querySelector('[data-c="0"]');
  // Gated on the first column being a LOAD, not on the exercise being isLifting():
  // that also demands a Reps column, so the station exercises whose second column
  // is Distance or Rounds got no autofill at all. Sleds and the farmers carry hit
  // this, and Walking/sandbag lunges had it too. These are exactly the loads Hyrox
  // needs trending, and a
  // blank weight field every week is how one quietly stops progressing.
  if(firstWeight && isLoadCol(ex.cols[0])){
    // Mirror the first set's weight into rows the user hasn't set themselves.
    // Track the last mirrored value so multi-digit entry keeps updating: typing
    // "6" then "0" fills every row with "60", not stuck at "6" (the old check
    // only filled empty rows, so after the first digit they were never updated).
    let mirrored=firstWeight.value||"";
    firstWeight.addEventListener("input", ()=>{
      const val=firstWeight.value;
      Array.from(tbody.rows).slice(1).forEach(tr=>{
        const w=tr.querySelector('[data-c="0"]');
        if(w && (!w.value || w.value===mirrored)) w.value=val;
      });
      mirrored=val;
    });
  }
  const firstLevel = tbody.rows[0] && tbody.rows[0].querySelector("[data-lv]");
  if(firstLevel){
    // The first set's level carries down to the sets still on the level it had, like the weight.
    let mirrored=firstLevel.value;
    firstLevel.addEventListener("change", ()=>{
      Array.from(tbody.rows).slice(1).forEach(tr=>{
        const s=tr.querySelector("[data-lv]");
        if(s && s.value===mirrored) s.value=firstLevel.value;
      });
      mirrored=firstLevel.value;
    });
  }
  if(ex.warmup && ex.warmup.indexOf("%")>=0){
    updateWarmup(card, ex);
    tbody.addEventListener("input", ()=>updateWarmup(card, ex));
  }
  wireMachineSettings(card, ex);
  const runBtn=card.querySelector("[data-runimport]");
  if(runBtn){
    const fileInp=card.querySelector("[data-runfile]");
    runBtn.onclick=()=>fileInp.click();
    fileInp.onchange=e=>{
      const f=e.target.files[0]; if(!f) return;
      const rd=new FileReader();
      rd.onload=()=>importRunIntoCard(rd.result, ex, card);
      rd.readAsText(f);
      fileInp.value="";
    };
  }
}

// Whether a row of trimmed values is a set worth keeping: it holds something, and a loaded
// exercise whose second column is empty is not a set. The weight
// mirroring fills the rows below the one being typed, so stopping at one set
// left "60kg and no reps" rows behind - saved, because they had data in them,
// and counted as sets by the weekly muscle card. Volume and PRs were always
// safe (both need reps), the set COUNT was not.
//
// Narrow on purpose. It fires only when the first column is a load, which is
// every lift and every station exercise and NOTHING else: a run is
// Distance/Time, so the blank row Garmin fills later is untouched, and so are
// the cm flexibility tests, the Min/Notes walk and the Rounds/Notes mobility
// work. It also only looks at the SECOND column, so a set logged with reps and
// no weight - which is how the hack squat is logged - still saves.
function isSetRow(cols, vals){
  return vals.some(v=>v!=="") && !(isLoadCol((cols||[""])[0]) && !String(vals[1]||"").trim());
}
// The entry logged on one exercise card, or null when nothing was entered.
function readEntryFromCard(card, ex){
  const name=ex.name || card.dataset.name;
  const rows=[], warmup=[], done=[], rowLevels=[];
  card.querySelectorAll("tbody tr").forEach(tr=>{
    const vals=Array.from(tr.querySelectorAll('[data-c]')).map(inp=>inp.value.trim());
    if(isSetRow(ex.cols, vals)){
      if(tr.classList.contains("wset")) warmup.push(rows.length);
      // Indices into the SAVED rows, not the drawn ones - a row left empty is
      // dropped above, so the two lists drift apart without this.
      const cb=tr.querySelector("[data-done]");
      if(cb && cb.checked) done.push(rows.length);
      const lv=tr.querySelector("[data-lv]");
      if(lv) rowLevels.push(lv.value);
      rows.push(vals);
    }
  });
  const rpeSel=card.querySelector('[data-exrpe] button.sel');
  // A running exercise is still recorded even with nothing typed in - that's
  // the whole point of "just log & save" on a cardio day (see the cardio-day
  // hint in renderLog): the Garmin sync fills the blank row in later, but
  // only if the entry (and garminWanted below) actually exists to fill.
  if(!(rows.length || isRunning(ex))) return null;
  const en={name,cols:ex.cols.slice(),rows}; if(warmup.length) en.warmup=warmup;
  // Which sets were ticked, so the weekly muscle card can show what has
  // actually been done against what was planned. Older entries carry none,
  // so the bar only counts sessions saved with them.
  if(done.length) en.done=done;
  if(rowLevels.length){ en.rowLevels=rowLevels; en.levels=ex.levels.slice(); }
  // Seconds from the first set ticked to the last (2 Nov).
  const tk=(exTicks[draftKey()]||{})[name];
  const secs=tk ? Math.round((tk[1]-tk[0])/1000) : 0;
  if(secs>0) en.secs=secs;
  if(rpeSel) en.rpe=rpeSel.dataset.d;
  // Just a tick, for the coach to read - it does not split the trend or the
  // PR, because the load is the same either way.
  const smithEl=card.querySelector('[data-exsmith]');
  if(smithEl && smithEl.checked) en.smith=true;
  // Stamp the load type onto the entry so it scores the same for ever, even
  // if the exercise is later re-flagged or dropped from the program.
  if(ex.load){ en.load=ex.load; if(ex.bwPct) en.bwPct=ex.bwPct; }
  // Which way is better travel on a flexibility test. Same reasoning as
  // load above: without it on the entry, an old measurement reads as a
  // gap-to-close the moment the exercise changes or leaves the program.
  if(ex.betterWhen) en.betterWhen=ex.betterWhen;
  if(isTimed(ex)) en.timed=true;
  if(ex.muscles&&ex.muscles.length) en.muscles=ex.muscles.slice();
  return en;
}
// The record an entry sets against the earlier bests in `prev` (see prevBestLookup): null, or
// {pr, weight, hold}. A lift's pr is its new best load. A timed hold's pr is the longest hold, at
// `weight` kg, and `hold` is true. A first-ever set is no record.
function entryPr(en, person, date, prev){
  if(isTimed(en)){
    var top={}, found=null;
    workRows(en).forEach(function(r){ var w=holdWeight(r[0]), s=parseRest(r[1]); if(s>(top[w]||0)) top[w]=s; });
    Object.keys(top).some(function(k){
      var before=prev.hold(en.name, +k);
      if(!(before>0 && top[k]>before)) return false;
      found={pr:top[k], weight:+k, hold:true}; return true;
    });
    return found;
  }
  if(!isLifting(en)) return null; // col-0 is only a weight (kg) for lifting entries
  var ws=workRows(en).map(function(r){return setLoad(en, r[0], person, date);}).filter(function(v){return !isNaN(v);});
  if(!ws.length) return null;
  var thisMax=Math.max.apply(null,ws), before=prev.best(en.name);
  return before>-Infinity && thisMax>before ? {pr:Math.round(thisMax*10)/10, weight:null, hold:false} : null;
}
// Stamps 'pr' on the entries that beat this person's earlier best and returns them as a list.
// `prev` defaults to the bests in the saved logs.
function findPrs(entries, person, date, prev){
  var prs=[];
  prev=prev||prevBestLookup(logIndex(person));
  entries.forEach(function(en){
    var r=entryPr(en, person, date, prev);
    if(!r) return;
    en.pr=r.pr;
    prs.push(r.hold ? {name:en.name, weight:r.weight, hold:r.pr} : {name:en.name, weight:r.pr});
  });
  return prs;
}
// The flags a changed session can move. Walks the person's logs in date then id order with a
// running best, the way the logs were saved, and from `fromLog` onward works out again the pr of
// each entry named in `names`. Returns the entries whose flag flips (and, on fromLog itself, whose
// value changes) as {log, entry, name, was, now}, without writing anything.
const byDateThenId=(a,b)=> a.date<b.date?-1 : a.date>b.date?1 : a.id<b.id?-1 : a.id>b.id?1 : 0;
function prChanges(person, names, fromLog){
  const want=new Set(names), changes=[];
  if(!want.size) return changes;
  const idx=newLogIndex(), prev=prevBestLookup(idx);
  let live=false;
  state.logs.filter(function(l){ return l && l.person===person; }).sort(byDateThenId).forEach(function(l){
    const isFrom=String(l.id)===String(fromLog.id);
    if(isFrom) live=true;
    if(live) (l.entries||[]).forEach(function(en){
      if(!want.has(en.name) || !en.rows) return;
      const r=entryPr(en, person, l.date, prev), was=en.pr==null ? null : en.pr, now=r ? r.pr : null;
      if((was===null)!==(now===null) || (isFrom && now!==was)) changes.push({log:l, entry:en, name:en.name, was:was, now:now});
    });
    indexLog(idx, l, person);
  });
  return changes;
}
// Writes prChanges' result and stamps updatedAt on the logs it touched, and only those.
function applyPrChanges(changes, now){
  changes.forEach(function(c){
    if(c.now===null) delete c.entry.pr; else c.entry.pr=c.now;
    c.log.updatedAt=now;
  });
}
function recheckPrs(person, names, fromLog){
  const changes=prChanges(person, names, fromLog);
  applyPrChanges(changes, Date.now());
  return changes;
}
// This person's session is over; the other's is not.
function clearDraftState(){
  const key=draftKey();
  delete formDrafts[key];
  delete sessionTimers[key];
  delete formExtras[key];
  delete restStarts[key];
  delete exTicks[key];
  Object.keys(holdStarts).forEach(k=>{ if(k.indexOf(key+"|")===0) delete holdStarts[k]; });
  saveDrafts();
}
function saveSession(){
  const sess=progOf().sessions[curSession];
  const exs=logExercises();
  const person=state.people[state.activePerson];
  const date=document.getElementById("logDate").value || todayStr();
  const sel=document.querySelector("#diff button.sel");
  const difficulty = sel? +sel.dataset.d : null;
  const feedback=document.getElementById("feedback").value.trim();
  const entries=[];
  document.querySelectorAll("#exForm .ex").forEach(card=>{
    const en=readEntryFromCard(card, exs[+card.dataset.ei] || {cols:["Weight (kg)","Reps"], name:card.dataset.name});
    if(en) entries.push(en);
  });
  if(!entries.length && !feedback){ toast("Nothing entered yet"); return; }
  const volume=logVolume({entries, person, date});
  const prs=findPrs(entries, person, date);
  const durationSec = timerElapsed(getTimer());
  // updatedAt: every writer of a log stamps this (here, the note editor, and
  // mcp-garmin's enrichment). mergeRecord resolves a two-sided edit by it.
  const log={ id:Date.now(), updatedAt:Date.now(), date, person, sessionKey:curSession, sessionName:sess.name,
    entries, feedback, difficulty, volume, durationSec };
  // Cardio session: flag it so the Garmin sync (laptop) can link the activity's extra
  // data (HR, zones, cadence, calories, and splits when the run row was left blank).
  // Keyed on the SESSION being cardio, not on it containing a cardio exercise - see
  // isCardioSession. Cleared once linked; see mcp-garmin.
  if(isCardioSession(sess)) log.garminWanted=true;
  state.logs.push(log); save();
  // Anything added for today that was actually logged is offered to the program
  // on the save popup - grab it before the form's extras are cleared.
  const loggedNames={}; entries.forEach(function(en){ loggedNames[en.name]=true; });
  const promotable=(formExtras[draftKey()]||[]).filter(function(ex){ return loggedNames[ex.name]; });
  const promoteKey=curSession;
  clearDraftState();
  justSavedId=log.id;
  switchTab("history", true); // draft just cleared above - don't re-capture it
  showSaveSummary(volume, prs, entries, promotable, promoteKey);
  autoSync(); // push this session to the shared store automatically (if sync is set up)
}

// ---- Editing saved sessions ----
// "Edit sets" in an open History card opens editLogDlg: the sets, warm-up marks, RPE, session
// difficulty and note of one saved session. The dialog is modal, so the person toggle is out of
// reach while it is open, and everything it holds belongs to the one log it was opened on (editLogId).
// applyLogEdit writes the result back and changes nothing else about the log.
let editLogId=null, editLogAt=0; // the log in the dialog, and its updatedAt when the dialog opened
let editLogStart=""; // the dialog's content as opened, to tell whether anything was changed
const sameJson=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const trimRow=r=>(r||[]).map(v=>String(v==null?"":v).trim());
const numSort=(a,b)=>a-b;
// Stores a list of row numbers on an entry, or drops the key when the list is empty.
function setIndexList(en, key, list){ if(list.length) en[key]=list; else delete en[key]; }
// A copy of one entry with its sets replaced by the edit: {rows, warmup, done, rpe}, the warm-up and
// done lists counting the rows as given. Rows that hold no set are dropped the way a save drops them and
// the lists renumbered. An entry whose rows and marks are as they were keeps its saved rows untouched.
// Every other key stays as it was.
function editedEntry(en, ed){
  const out=clone(en), raw=(ed.rows||[]).map(trimRow), warm=ed.warmup||[], done=ed.done||[], lv=ed.rowLevels;
  const same=sameJson(raw, (en.rows||[]).map(trimRow))
    && sameJson(warm.slice().sort(numSort), (en.warmup||[]).slice().sort(numSort))
    && sameJson(done.slice().sort(numSort), (en.done||[]).slice().sort(numSort))
    && (!lv || sameJson(lv, en.rowLevels||[]));
  if(!same){
    const rows=[], warmup=[], ticked=[], levels=[];
    raw.forEach(function(vals, i){
      if(!isSetRow(en.cols, vals)) return;
      if(warm.indexOf(i)>=0) warmup.push(rows.length);
      if(done.indexOf(i)>=0) ticked.push(rows.length);
      if(lv) levels.push(lv[i]);
      rows.push(vals);
    });
    out.rows=rows; setIndexList(out, "warmup", warmup); setIndexList(out, "done", ticked);
    if(lv) out.rowLevels=levels;
  }
  if(ed.rpe!==undefined && String(ed.rpe==null?"":ed.rpe)!==String(en.rpe==null?"":en.rpe)){
    if(ed.rpe==null || ed.rpe==="") delete out.rpe; else out.rpe=String(ed.rpe);
  }
  return out;
}
// Writes an edit into a saved log: edit = {entries:[{rows, warmup, done, rpe}, ...] by position in
// log.entries, feedback, difficulty}, any part left out staying as it is. Only those keys change, plus
// volume, editedAt and updatedAt (both `now`). An exercise left with no sets is dropped, except a run,
// which stays for the watch to fill. The id, date and session never change. Returns {changed, names},
// names being the exercises whose sets or warm-up marks changed, for the PR recheck.
function applyLogEdit(log, edit, now){
  const old=log.entries||[], kept=[], names=new Set();
  let runRowsEdited=false;
  old.forEach(function(en, i){
    const ed=(edit.entries||[])[i];
    if(!ed){ kept.push(en); return; }
    const ne=editedEntry(en, ed);
    if(!ne.rows.length && !isRunning(ne) && (en.rows||[]).length){ names.add(en.name); return; }
    if(!sameJson(ne.rows, en.rows) || !sameJson(ne.warmup||[], en.warmup||[])) names.add(en.name);
    if(isRunning(ne) && !sameJson(ne.rows, en.rows)) runRowsEdited=true;
    kept.push(ne);
  });
  const feedback=edit.feedback===undefined ? (log.feedback||"") : String(edit.feedback).trim();
  const difficulty=edit.difficulty===undefined ? (log.difficulty==null ? null : log.difficulty) : edit.difficulty;
  const same=sameJson(kept, old) && feedback===(log.feedback||"") && difficulty===(log.difficulty==null ? null : log.difficulty);
  if(same) return {changed:false, names:[]};
  log.entries=kept;
  if(feedback!==(log.feedback||"")) log.feedback=feedback;
  if(difficulty!==(log.difficulty==null ? null : log.difficulty)) log.difficulty=difficulty;
  // Rows the sync wrote from the watch are replaced when it finds better ones; rows someone edited are not.
  const g=log.garmin;
  if(runRowsEdited && g && /^(reps|laps)/.test(String(g.rows_from||""))) g.rows_from="edited in app";
  log.volume=logVolume(log);
  log.editedAt=now; log.updatedAt=now;
  return {changed:true, names:Array.from(names)};
}
// Applies an edit, rechecks the records it can move, records an undo step, saves and syncs. Returns
// the PR flags that moved, or null when the edit changed nothing.
function commitLogEdit(log, edit){
  const now=Date.now(), before=snapLog(log), res=applyLogEdit(log, edit, now);
  if(!res.changed) return null;
  const flips=prChanges(log.person, res.names, log);
  const touched=[log];
  flips.forEach(c=>{ if(touched.indexOf(c.log)<0) touched.push(c.log); });
  const befores=touched.map(l=>l===log ? before : snapLog(l));
  applyPrChanges(flips, now);
  pushUndo(log.person, {kind:"edit", at:now, names:res.names,
    logs:touched.map((l, i)=>({id:l.id, before:befores[i], after:snapLog(l)}))});
  save();
  syncNow(true); // quiet, and a no-op when sync is not set up - the same push the note editor makes
  return flips.filter(c=>(c.was===null)!==(c.now===null));
}
const shortDate=d=>new Date(d+"T12:00:00").toLocaleDateString("en-GB",{day:"numeric", month:"short"});
// "Saved - PR now on 2 Nov Bench press, removed from 9 Nov Bench press": what an edit did to the records.
function editToast(flips){
  const list=function(cs){
    const names=cs.slice(0,3).map(c=>shortDate(c.log.date)+" "+c.name);
    return names.join(", ")+(cs.length>3 ? " and "+(cs.length-3)+" more" : "");
  };
  const gained=flips.filter(c=>c.now!==null), lost=flips.filter(c=>c.now===null);
  const parts=[];
  if(gained.length) parts.push("PR now on "+list(gained));
  if(lost.length) parts.push((gained.length ? "" : "PR ")+"removed from "+list(lost));
  return "Saved"+(parts.length ? " - "+parts.join(", ") : "");
}
function editRowHtml(en, vals, n, warm, done, level){
  const cells=(hasLevels(en) ? '<td class="lv-cell">'+levelSelectHtml(en.levels, level||en.levels[0])+'</td>' : '')+en.cols.map(function(c, ci){
    const v=vals[ci];
    return '<td><input data-c="'+ci+'"'+colInputAttr(en, ci)+' value="'+esc(v==null ? "" : v)+'" placeholder="'+esc(colLabel(c))+'"></td>';
  }).join("");
  return '<tr'+(warm ? ' class="wset"' : '')+' data-done="'+(done ? 1 : 0)+'">'
    + '<td class="setno" data-setno title="Tap to mark as a warm-up set">'+(warm ? 'W' : n)+'</td>'+cells
    + '<td class="rm-cell"><button type="button" class="mini ico" data-erm title="Remove this set" aria-label="Remove this set">&#10005;</button></td></tr>';
}
function editExHtml(en, ei){
  const wu=en.warmup||[], dn=en.done||[];
  const rows=(en.rows||[]).map((r, ri)=>editRowHtml(en, r, ri+1, wu.indexOf(ri)>=0, dn.indexOf(ri)>=0, (en.rowLevels||[])[ri])).join("");
  return '<div class="ed-ex" data-eex="'+ei+'" data-hasdone="'+(Array.isArray(en.done) ? 1 : 0)+'">'
    + '<div class="ed-name">'+esc(en.name)+(en.pr ? ' '+PR_BADGE : '')+'</div>'
    + '<div class="sets-wrap"><table class="sets"><thead><tr><th class="setno-h">Set</th>'+(hasLevels(en) ? '<th>Level</th>' : '')
    + en.cols.map(c=>'<th>'+esc(colLabel(c))+'</th>').join("")+'<th class="rm-cell"></th></tr></thead><tbody>'+rows+'</tbody></table></div>'
    + (ratesRpe(en) || en.rpe!=null ? '<div class="rpe"><div class="rpe-lbl">RPE</div><div class="diff diff-sm" data-exrpe>'+diffButtonsHtml(true)+'</div></div>' : '')
    + '<div class="row" style="justify-content:flex-end;margin-top:6px"><button type="button" class="mini" data-eadd>+ set</button></div></div>';
}
// Selects the button of a 1-10 picker that matches `value`, if there is one.
function selectPicked(box, value){
  box.querySelectorAll("button").forEach(b=>b.classList.toggle("sel", value!=null && b.dataset.d===String(value)));
}
function renumberEditRows(tbody){
  Array.from(tbody.rows).forEach((tr, i)=>{
    tr.querySelector("[data-setno]").textContent=tr.classList.contains("wset") ? "W" : i+1;
  });
}
function wireEditRow(tr, en){
  const tbody=tr.parentNode;
  tr.querySelector("[data-erm]").onclick=()=>{ tr.remove(); renumberEditRows(tbody); };
  tr.querySelector("[data-setno]").onclick=()=>{ tr.classList.toggle("wset"); renumberEditRows(tbody); };
  if(isRunning(en)) tr.querySelectorAll("[data-c]").forEach(inp=>inp.addEventListener("input", ()=>updatePace(tr, en)));
}
function addEditRow(card, en){
  const tbody=card.querySelector("tbody");
  // A lift starts at the weight above it, the way the log form mirrors the first weight down.
  const above=isLifting(en) ? Array.from(tbody.querySelectorAll('tr:not(.wset) [data-c="0"]')).map(i=>i.value).filter(Boolean).pop() : "";
  const vals=en.cols.map((c, ci)=>ci===0 ? (above||"") : "");
  const levelAbove=Array.from(tbody.querySelectorAll("[data-lv]")).map(s=>s.value).pop();
  tbody.insertAdjacentHTML("beforeend", editRowHtml(en, vals, tbody.rows.length+1, false, card.dataset.hasdone==="1", levelAbove));
  wireEditRow(tbody.rows[tbody.rows.length-1], en);
}
function openEditLog(id){
  const log=state.logs.find(l=>String(l.id)===String(id));
  if(!log) return;
  editLogId=log.id; editLogAt=+log.updatedAt||0;
  document.getElementById("editLogTitle").textContent=log.sessionName;
  document.getElementById("editLogSub").innerHTML=esc(shortDate(log.date))+' &middot; <span class="pill" data-sw="'+personSwatch(log.person)+'">'+esc(log.person)+'</span>';
  const body=document.getElementById("editLogBody");
  body.innerHTML=(log.entries||[]).map(editExHtml).join("") || '<div class="hint">This session has no sets saved.</div>';
  body.querySelectorAll("[data-eex]").forEach(card=>{
    const en=log.entries[+card.dataset.eex];
    Array.from(card.querySelector("tbody").rows).forEach(tr=>wireEditRow(tr, en));
    card.querySelector("[data-eadd]").onclick=()=>addEditRow(card, en);
    const rpe=card.querySelector("[data-exrpe]");
    if(rpe){ selectPicked(rpe, en.rpe); wireSingleSelect(rpe, true); }
  });
  const diff=document.getElementById("editLogDiff");
  diff.innerHTML=diffButtonsHtml(true);
  selectPicked(diff, log.difficulty); wireSingleSelect(diff, true);
  document.getElementById("editLogFb").value=log.feedback||"";
  showDiscardAsk(false);
  editLogStart=JSON.stringify(readEditDialog());
  document.getElementById("editLogDlg").showModal();
}
function showDiscardAsk(show){
  const ask=document.getElementById("editLogDiscard");
  ask.hidden=!show;
  if(show) ask.scrollIntoView({block:"nearest"});
}
// Cancel and Esc close the dialog at once when nothing was changed, and ask first when something was.
function closeEditLog(){
  if(JSON.stringify(readEditDialog())===editLogStart) document.getElementById("editLogDlg").close();
  else showDiscardAsk(true);
}
// The dialog's content as an edit for applyLogEdit.
function readEditDialog(){
  const entries=[];
  document.querySelectorAll("#editLogBody [data-eex]").forEach(card=>{
    const rows=[], warmup=[], done=[];
    Array.from(card.querySelector("tbody").rows).forEach((tr, i)=>{
      rows.push(Array.from(tr.querySelectorAll("[data-c]")).map(inp=>inp.value));
      if(tr.classList.contains("wset")) warmup.push(i);
      if(tr.dataset.done==="1") done.push(i);
    });
    const ed={rows, warmup, done}, rpe=card.querySelector("[data-exrpe]");
    if(card.querySelector("[data-lv]")) ed.rowLevels=Array.from(card.querySelectorAll("tbody [data-lv]")).map(s=>s.value);
    if(rpe){ const sel=rpe.querySelector("button.sel"); ed.rpe=sel ? sel.dataset.d : ""; }
    entries[+card.dataset.eex]=ed;
  });
  const sel=document.querySelector("#editLogDiff button.sel");
  return {entries, feedback:document.getElementById("editLogFb").value, difficulty:sel ? +sel.dataset.d : null};
}
function saveEditDialog(){
  const dlg=document.getElementById("editLogDlg"), log=state.logs.find(l=>String(l.id)===String(editLogId));
  if(!log){ dlg.close(); toast("That session is gone"); return; }
  // A sync that landed while the dialog was open (the watch filling in a run, say) moved the log on.
  if((+log.updatedAt||0)!==editLogAt && !confirm("This session was updated by a sync while you were editing. Save your changes over it?")) return;
  const flips=commitLogEdit(log, readEditDialog());
  dlg.close();
  if(!flips){ toast("No changes"); return; }
  justSavedId=log.id; // the card stays open
  renderView();
  toast(editToast(flips), 5000);
}

// ---- Undo for edited sessions and notes ----
// The last few edits of each person, kept on this device only. They live in their own localStorage key,
// outside the export and the sync, like the form drafts: an undo list is this phone's own history.
// A step holds, for every log it touched (the edited session and any other whose PR flag flipped), a
// copy of what the edit changed before and after. Undo restores the "before" side as a new edit.
const UNDO_KEY=KEY+"_undo", UNDO_MAX=5, UNDO_TTL_MS=14*24*60*60*1000;
function loadUndo(){
  try{ const u=JSON.parse(localStorage.getItem(UNDO_KEY)); return u && typeof u==="object" ? u : {}; }catch(e){ return {}; }
}
function saveUndo(all){ try{ localStorage.setItem(UNDO_KEY, JSON.stringify(all)); }catch(e){} }
function logById(id){ return state.logs.find(l=>String(l.id)===String(id)); }
// What an edit can change on a log. A note step keeps the feedback alone.
function snapLog(l){
  const g=l.garmin||{};
  return clone({entries:l.entries||[], feedback:l.feedback||"", difficulty:l.difficulty==null ? null : l.difficulty,
    rowsFrom:g.rows_from==null ? null : g.rows_from, editedAt:l.editedAt==null ? null : l.editedAt});
}
// A person's steps, oldest first, without those older than UNDO_TTL_MS or whose session is deleted.
function undoSteps(person){
  const all=loadUndo(), now=Date.now(), had=all[person]||[];
  const keep=had.filter(s=>now-s.at<UNDO_TTL_MS && logById(s.logs[0].id));
  if(keep.length!==had.length){ if(keep.length) all[person]=keep; else delete all[person]; saveUndo(all); }
  return keep;
}
function newestUndo(person){ return undoSteps(person).pop()||null; }
function pushUndo(person, step){
  const all=loadUndo();
  all[person]=undoSteps(person).concat([step]).slice(-UNDO_MAX);
  saveUndo(all);
}
function popUndo(person){
  const all=loadUndo();
  (all[person]||[]).pop();
  if(all[person] && !all[person].length) delete all[person];
  saveUndo(all);
}
// Puts the parts of a snapshot back. editedAt goes back to null rather than being deleted, so a sync
// cannot bring the old value back from the other copy (mergeRecord adopts a key we do not hold).
function restoreSnap(l, s, now){
  if(s.entries){ l.entries=clone(s.entries); l.volume=logVolume(l); }
  if("feedback" in s) l.feedback=s.feedback;
  if("difficulty" in s) l.difficulty=s.difficulty;
  if("rowsFrom" in s && l.garmin){ if(s.rowsFrom===null) delete l.garmin.rows_from; else l.garmin.rows_from=s.rowsFrom; }
  if("editedAt" in s && (s.editedAt!==null || "editedAt" in l)) l.editedAt=s.editedAt;
  l.updatedAt=now;
}
// Whether any session of the step has moved on from the state the edit left it in.
function undoDrifted(step){
  return step.logs.some(function(x){
    const l=logById(x.id), now=l && snapLog(l);
    return l && Object.keys(x.after).some(k=>!sameJson(now[k], x.after[k]));
  });
}
// Undoes the person's newest step as a fresh edit: restores each session, rechecks the records of the
// exercises the step changed, and drops the step. Returns the step, or null when there is none.
function undoStep(person, now){
  const step=newestUndo(person);
  if(!step) return null;
  const logs=step.logs.map(x=>({x:x, l:logById(x.id)})).filter(o=>o.l);
  logs.forEach(o=>restoreSnap(o.l, o.x.before, now));
  applyPrChanges(prChanges(person, step.names||[], logs[0].l), now);
  popUndo(person);
  return step;
}
function undoLastEdit(person){
  const step=newestUndo(person);
  if(!step) return;
  if(undoDrifted(step) && !confirm("This session has changed since that edit, for example by a sync. Undo anyway?")) return;
  undoStep(person, Date.now());
  save();
  syncNow(true);
  justSavedId=step.logs[0].id;
  renderView();
  toast(step.kind==="note" ? "Note put back" : "Edit undone");
}
// The Undo button sits on the card of each person's newest step only, so steps come off last first.
function paintUndoSlots(){
  const newest={};
  document.querySelectorAll("[data-undoslot]").forEach(slot=>{
    const log=logById(slot.dataset.undoslot);
    if(!log) return;
    if(!(log.person in newest)) newest[log.person]=newestUndo(log.person);
    const step=newest[log.person], mine=step && String(step.logs[0].id)===String(log.id);
    slot.innerHTML=mine ? '<button class="mini" data-undo="'+log.id+'">'+(step.kind==="note" ? "Undo note" : "Undo edit")+'</button>' : "";
    if(mine) slot.firstChild.onclick=()=>undoLastEdit(log.person);
  });
}

// Whose sessions the History list shows. Kept across re-renders (a person switch,
// a delete) for the life of the page; starts on Everyone, as the dropdown did.
let histWho="all";
function renderHistory(){
  const logs=[...state.logs].sort((a,b)=> (a.date<b.date?1:a.date>b.date?-1:b.id-a.id));
  if(histWho!=="all" && state.people.indexOf(histWho)<0) histWho="all";
  const whoBtn=(v,label)=>'<button data-who="'+esc(v)+'" class="'+(histWho===v?'active':'')+'">'+esc(label)+'</button>';
  let html='<div class="card pane-card"><div class="ptoggle pane-toggle" id="histFilter">'
    + whoBtn("all","Everyone") + state.people.filter(Boolean).map(p=>whoBtn(p,p)).join("")
    + '</div></div>';
  if(!logs.length){
    html+='<div class="card empty">No sessions logged yet.<br>Tap <b>Log it</b> on <b>Home</b> to record your first one.</div>';
    document.getElementById("view").innerHTML=html; return;
  }
  // This-week summary for the active person (volume, sessions, muscle heatmap).
  const p=state.people[state.activePerson];
  const pc = personSwatch(p);
  const thisWk=weekMonday(localDateStr());
  const wkLogs=state.logs.filter(l=>l.person===p && weekMonday(l.date)===thisWk);
  const wkVol=wkLogs.reduce((t,l)=>t+logVolume(l),0);
  // Design v3: seven day squares (filled = something saved that day, outlined =
  // today) and the last eight weeks' volume as plain bars, this week in the
  // person's colour. The muscle body-map that lived here went: Home's "What the
  // week trains" answers the same question per muscle.
  const today=localDateStr();
  const logged={}; wkLogs.forEach(l=>{ logged[l.date]=1; });
  const days=[0,1,2,3,4,5,6].map(i=>shiftDate(thisWk,i));
  const vm={}; weeklyVolumes(p).forEach(w=>{ vm[w.week]=w.volume; });
  const weeks=[7,6,5,4,3,2,1,0].map(i=>shiftDate(thisWk,-7*i));
  const vMax=Math.max.apply(null, weeks.map(w=>vm[w]||0).concat([1]));
  html+='<div class="card"><div class="sec-title">'+ico("calendar")+'This week · '+esc(p)+' <span class="pill" data-sw="'+pc+'">'+wkLogs.length+' session'+(wkLogs.length===1?"":"s")+'</span></div>'
    + '<div class="wk-vol"><b class="num">'+wkVol.toLocaleString()+'</b> <span>kg volume</span></div>'
    + '<div class="wk-days">'+days.map((d,i)=>'<div class="wk-day'+(logged[d]?' on':'')+(d===today?' today':'')+'"><i></i><span>'+"MTWTFSS"[i]+'</span></div>').join("")+'</div>'
    + '<div class="rpe-lbl" style="margin-top:14px">Weekly volume · 8 weeks</div>'
    + '<div class="wk-bars">'+weeks.map(w=>{
        const v=vm[w]||0;
        return '<div class="wk-bar'+(w===thisWk?' cur':'')+'" title="'+esc(w)+' · '+v.toLocaleString()+' kg">'
          + '<div class="wk-track"><i style="height:'+(v?Math.max(4,Math.round(v/vMax*100)):0)+'%"></i></div>'
          + '<span class="num">'+(+w.slice(8))+'/'+(+w.slice(5,7))+'</span></div>';
      }).join("")+'</div></div>';
  html+='<div class="sec-title" style="margin:6px 4px 10px">'+logs.length+' session'+(logs.length===1?"":"s")+'</div>';
  html+='<div id="histList"></div>';
  document.getElementById("view").innerHTML=html;
  document.querySelectorAll("#histFilter [data-who]").forEach(b=>b.onclick=()=>{
    histWho=b.dataset.who;
    document.querySelectorAll("#histFilter [data-who]").forEach(x=>x.classList.toggle("active", x===b));
    drawHist(histWho);
  });
  drawHist(histWho);
}
// The extra info Garmin adds to a linked cardio session (see mcp-garmin). Themed box.
// Every line here is skipped when the field is absent, which is what keeps one box
// readable across different watches and a hand-typed session: some watches add
// power and ground contact and others do not record either, and VO2max only
// appears for outdoor runs.
function garminLine(l){
  const g=l.garmin; if(!g || !featOn(l.person, "garmin")) return "";
  const bits=[];
  if(g.avg_hr!=null) bits.push("avg HR "+g.avg_hr);
  if(g.max_hr!=null) bits.push("max "+g.max_hr);
  if(g.min_hr!=null) bits.push("min "+g.min_hr);
  if(g.cadence_spm!=null) bits.push("cadence "+g.cadence_spm+" spm");
  if(g.elevation_gain_m!=null) bits.push("+"+g.elevation_gain_m+" m");
  if(g.calories!=null) bits.push(g.calories+" kcal");
  if(g.moving_time) bits.push("moving "+g.moving_time);
  if(g.training_effect!=null) bits.push("TE "+g.training_effect
    + (g.effect_label?" ("+g.effect_label.toLowerCase()+")":""));
  if(g.vo2max!=null) bits.push("VO₂ "+g.vo2max);
  // Form and output, on their own line - it's a different kind of information from
  // the effort summary above and reads better split than in one long run-on.
  const form=[];
  if(g.stride_length_cm!=null) form.push("stride "+g.stride_length_cm+" cm");
  if(g.ground_contact_ms!=null) form.push("ground contact "+g.ground_contact_ms+" ms");
  if(g.vertical_oscillation_cm!=null) form.push("bounce "+g.vertical_oscillation_cm+" cm");
  if(g.avg_power_w!=null) form.push("power "+g.avg_power_w+" W"
    + (g.max_power_w!=null?" (max "+g.max_power_w+")":""));
  const eff=g.efficiency||{};
  if(eff.watts_per_kg!=null) form.push(eff.watts_per_kg+" W/kg");
  if(eff.ef!=null) form.push("efficiency "+eff.ef);
  // What they told the watch afterwards, kept visibly separate from anything
  // measured - it's the one number here that's an opinion.
  const said=[];
  if(g.watch_rpe!=null) said.push("RPE "+g.watch_rpe+"/10");
  if(g.watch_feel) said.push("felt "+g.watch_feel);
  if(g.training_load!=null) said.push("load "+g.training_load);
  const iv=intervalStructureText(l.garmin);
  if(!(bits.length||form.length||said.length||iv)) return "";
  const row=(txt,pre)=>txt?'<div style="margin-top:4px">'+pre+esc(txt)+'</div>':"";
  return '<div class="garminbox"><b>Garmin</b> · '+bits.map(esc).join(" · ")
    + row(form.join(" · "),"")
    + row(said.join(" · "),"You said: ")
    + row(iv,"")+'</div>';
}
// The reps you actually did, read off the watch rather than typed. Garmin's laps
// can't show this - a treadmill auto-laps every 1km, so several 1-minute reps and
// their recoveries land inside a single lap.
//
// Two sources, and the better one wins. `reps` is Garmin's own run/walk split
// detection, which gives each rep individually along with the drift and recovery
// numbers below. `intervals` is the older speed-trace heuristic, kept because it's
// the only source when Garmin didn't segment the activity; it clips the belt's ramp
// up and down, so its reps read ~10s shorter. Per-rep detail is in the 🏃 Run pane;
// this is the one-line version for a History card.
function intervalStructureText(g){
  const reps=g&&g.reps, iv=g&&g.intervals;
  let s="";
  if(reps && (reps.reps||[]).length){
    const rs=reps.reps;
    const avg=a=>Math.round(a.reduce((t,n)=>t+n,0)/a.length);
    s=rs.length+" × "+fmtMmSs(avg(rs.map(r=>r.sec)))+" hard";
    const recs=rs.map(r=>r.recovery_sec).filter(v=>v!=null);
    if(recs.length) s+=", "+fmtMmSs(avg(recs))+" easy between";
  } else if(iv && iv.reps){
    s=iv.reps+" × "+fmtMmSs(iv.rep_sec_avg)+" hard";
    if(iv.recovery_sec_avg) s+=", "+fmtMmSs(iv.recovery_sec_avg)+" easy between";
  } else return "";
  const d=(reps||{}).derived||{};
  const extra=[];
  if(d.drift_bpm!=null) extra.push("drift "+(d.drift_bpm>0?"+":"")+d.drift_bpm+" bpm");
  if(d.hr_recovery_bpm!=null) extra.push("recovery −"+d.hr_recovery_bpm+" bpm");
  if(d.consistency_pct!=null) extra.push(d.consistency_pct+"% spread");
  if(d.fade_pct!=null) extra.push("fade "+d.fade_pct+"%");
  return "reps on the watch: "+s+(extra.length?" · "+extra.join(" · "):"");
}
function garminStatus(l){
  if(!featOn(l.person, "garmin")) return "";
  if(l.garminActivityId) return ' · Garmin';
  if(l.garminWanted) return ' · awaiting run…';
  return "";
}
// Parse "m:ss" / "h:mm:ss" to seconds; blank/invalid -> null.
function parseClock(s){
  if(s==null) return null; s=String(s).trim(); if(!s) return null;
  const p=s.split(":").map(Number); if(p.some(isNaN)) return null;
  return p.reduce((t,n)=>t*60+n,0);
}
// One-line summary of a session's run for the collapsed History row: total
// distance, time, average pace, and avg HR from the linked Garmin data.
// A real running split has distance. Garmin logs rest/auto laps at 0 km, which
// aren't splits and skew pace/totals - drop those (but keep blank-distance rows
// from manual entry). Used by both the collapsed summary and the splits table.
function isSplitRow(r, di){ const d=parseFloat(r[di]); return isNaN(d) || d>0; }
// Distance · time · avg pace · ♥ HR for one run entry (0-distance laps skipped).
// An interval piece is cardio the watch records but that isn't a distance+time
// run - treadmill reps logged as speeds. The program marks those with garminRun
// (see isGarminCardio), but a *logged* entry never carries that flag, so resolve
// it back to the program definition by name - the same fallback loadTypeOf uses.
function isIntervalEntry(e, person){
  if(!e || isRunning(e)) return false;
  const def=programExerciseByName(e.name, person);
  return !!(def && def.garminRun===true);
}
// Fastest single split, as m:ss per km. Computed from each row's own distance
// and time rather than the Pace column, which is only filled in for rows the
// app or the importer got to. Partial last splits are fine - a half km in half
// the time is the same pace - but zero-distance rows would divide by zero.
function bestPaceFromEntry(e){
  if(!e) return "";
  const di=colIndex(e,/dist/i), ti=colIndex(e,/time/i);
  if(di<0||ti<0) return "";
  let best=null;
  (e.rows||[]).forEach(r=>{
    const km=parseFloat(r[di]), sec=parseClock(r[ti]);
    if(isNaN(km)||km<=0||sec==null||sec<=0) return;
    const pace=(sec/60)/km;
    if(best==null||pace<best) best=pace;
  });
  return best==null ? "" : fmtPace(best)+"/km";
}
// Hardest effort in an interval entry: the biggest number in its first column,
// which is the "hard" one (Hard speed (km/h) / Easy speed (km/h)). Reported as a
// pace, because the Zone 2 card beside it on Home reports one - a treadmill
// speed and a run pace are the same thing measured two ways, and comparing them
// shouldn't mean doing 60/x in your head. Only km/h converts (60/x is only right
// for that); the column's own label supplies the unit, and anything else - mph,
// a machine "level", no unit at all - falls back to the raw number as before.
function bestSpeedFromEntry(e){
  if(!e||!e.cols||!e.cols.length) return "";
  let best=null;
  (e.rows||[]).forEach(r=>{
    const v=parseFloat(r&&r[0]);
    if(isNaN(v)||v<=0) return;
    if(best==null||v>best) best=v;
  });
  if(best==null) return "";
  const unit=((String(e.cols[0]).match(/\(([^)]+)\)/)||[])[1]||"").trim();
  if(/^km\s*\/\s*h$/i.test(unit)) return fmtPace(60/best)+"/km";
  return best+(unit?" "+unit:"");
}
function runSummaryFromEntry(e, garmin){
  if(!e) return "";
  const di=colIndex(e,/dist/i), ti=colIndex(e,/time/i);
  let km=0, sec=0;
  (e.rows||[]).forEach(r=>{ const d=parseFloat(r[di]); if(isNaN(d)||d<=0) return;
    km+=d; const t=parseClock(r[ti]); if(t!=null) sec+=t; });
  const bits=[];
  if(km>0) bits.push((Math.round(km*100)/100)+" km");
  if(sec>0) bits.push(fmtMmSs(sec));
  if(km>0&&sec>0) bits.push(fmtPace((sec/60)/km)+"/km");
  const g=garmin||{}; if(g.avg_hr!=null) bits.push("♥ "+g.avg_hr);
  return bits.join(" · ");
}
function runSummary(l){
  const e=(l.entries||[]).find(x=>isRunning(x)); if(!e) return null;
  return runSummaryFromEntry(e, l.garmin) || null;
}
// "Last time you did this one" card, shown at the top of an OPTIONAL session's
// log form. A scheduled session comes round every week, so the per-exercise
// Last column is enough context; an optional one might be three weeks apart,
// and by then "what did I actually do?" isn't a number you remember. Deliberately
// a read-out and not a target - the whole point of an optional session is that
// there's nothing to beat.
function lastTimeHtml(sess, prev){
  if(!sess || !isOptional(sess)) return "";
  if(!prev){
    return '<div class="cardio-note">'+ico("calendar")+'<b>First time for '+esc(sess.name)+'.</b> Nothing to match - '
      + 'just do what you fancy and it\'ll be here for reference next time.</div>';
  }
  const bits=[];
  const rs=runSummary(prev);
  if(rs) bits.push(rs);
  const g=prev.garmin||{};
  if(g.max_hr!=null) bits.push(g.max_hr+" max HR");
  if(logVolume(prev)) bits.push(logVolume(prev).toLocaleString()+" kg");
  if(prev.durationSec) bits.push(fmtDuration(prev.durationSec));
  if(prev.difficulty) bits.push("difficulty "+prev.difficulty+"/10");
  return '<div class="cardio-note">'+ico("calendar")+'<b>Last time</b> · '+esc(relTime(prev.date))+' ('+esc(prev.date)+')'
    + (bits.length?'<div style="margin-top:4px">'+bits.map(esc).join(' · ')+'</div>':'')
    + (prev.feedback?'<div class="ex-meta" style="margin-top:4px">'+esc(prev.feedback)+'</div>':'')
    + '</div>';
}
// One entry's detail row. Runs render as a proper splits table (per-lap
// distance/time/pace/HR) with a totals line; everything else stays a compact
// dot-joined list.
function entryDetailHtml(e){
  if(isRunning(e) && (e.rows||[]).length){
    const cols=e.cols||[];
    const di=colIndex(e,/dist/i), ti=colIndex(e,/time/i), pi=colIndex(e,/pace/i), hi=colIndex(e,/hr/i);
    const splitRows=e.rows.filter(r=>isSplitRow(r, di)); // drop 0-distance rest laps
    if(!splitRows.length) return '<tr><td colspan="2"><b>'+esc(e.name)+(e.pr?' '+PR_BADGE:'')+'</b></td></tr>';
    const head='<tr><th class="spl">#</th>'+cols.map(c=>'<th class="spl">'+esc(c)+'</th>').join("")+'</tr>';
    const body=splitRows.map((r,ri)=>'<tr><td class="spl">'+(ri+1)+'</td>'
      + cols.map((c,ci)=>'<td class="spl">'+esc(r[ci]!=null&&String(r[ci]).trim()!==""?String(r[ci]):"-")+'</td>').join("")+'</tr>').join("");
    let km=0, sec=0, hrSum=0, hrN=0;
    splitRows.forEach(r=>{ const d=parseFloat(r[di]); if(!isNaN(d)) km+=d;
      const t=parseClock(r[ti]); if(t!=null) sec+=t;
      if(hi>=0){ const h=parseFloat(r[hi]); if(!isNaN(h)){ hrSum+=h; hrN++; } } });
    const tot=cols.map((c,ci)=>{
      let v="";
      if(ci===di && km>0) v=Math.round(km*100)/100;
      else if(ci===ti && sec>0) v=fmtMmSs(sec);
      else if(ci===pi && km>0 && sec>0) v=fmtPace((sec/60)/km)+"/km";
      else if(ci===hi && hrN) v=Math.round(hrSum/hrN);
      return '<td class="spl">'+esc(String(v))+'</td>';
    }).join("");
    const totals=(km>0||sec>0)?'<tr class="tot"><td class="spl">Σ</td>'+tot+'</tr>':"";
    return '<tr><td colspan="2"><b>'+esc(e.name)+(e.pr?' '+PR_BADGE:'')+'</b>'
      + '<div class="splits-wrap"><table class="splits">'+head+body+totals+'</table></div></td></tr>';
  }
  return '<tr><td><b>'+esc(e.name)+(e.pr?' '+PR_BADGE:'')+'</b>'+(e.smith?' <span class="hint" style="margin:0">Smith</span>':'')+(e.rpe!=null?' <span class="hint" style="margin:0">RPE '+esc(e.rpe)+'</span>':'')+'</td><td>'
    + e.rows.map((r,ri)=>{
        let s=esc(entryRowPlain(e, ri));
        return (e.warmup&&e.warmup.indexOf(ri)>=0)?'<span class="wu-tag">'+s+' (w)</span>':s;
      }).join(" · ")+'</td></tr>';
}
// Your own notes on a logged session. These used to be write-once - the only
// place to type one was the log form, before saving - so remembering something
// afterwards had nowhere to go. Editable here instead, saved on blur like the
// Program tab's warm-up / cool-down notes. The read-out and the editor swap
// places; the read-out is always rendered (hidden when empty) so there's
// something to reveal after a note is added to a session that had none.
function histNoteHtml(l){
  const fb=l.feedback||"";
  return '<div class="fb" data-fbview="'+l.id+'"'+(fb?"":" hidden")+'>'+esc(fb)+'</div>'
    + '<div class="notes-wrap" data-fbwrap="'+l.id+'" hidden>'
      + '<textarea class="notes" data-fbta="'+l.id+'" rows="2" placeholder="e.g. Right knee tight on squats. Felt strong today.">'+esc(fb)+'</textarea></div>'
    + '<div class="row" style="justify-content:flex-end;margin-top:7px">'
      + '<span data-undoslot="'+l.id+'"></span>'
      + '<button class="mini" data-editsets="'+l.id+'">Edit sets</button>'
      + '<button class="mini" data-fbedit="'+l.id+'">'+(fb?"Edit note":"Add a note")+'</button></div>';
}
function wireHistNotes(){
  const commit=ta=>{
    const log=logById(ta.dataset.fbta); if(!log) return false;
    const v=ta.value.trim();
    if(v===(log.feedback||"")) return false;
    const was=log.feedback||"";
    // Store a cleared note as "" rather than deleting the key: mergeRecord treats a
    // key we hold as our deliberate value, so "I removed this note" has to be
    // representable or the next pull puts the old one back.
    log.feedback=v;
    log.updatedAt=Date.now();
    pushUndo(log.person, {kind:"note", at:log.updatedAt, names:[], logs:[{id:log.id, before:{feedback:was}, after:{feedback:v}}]});
    paintUndoSlots();
    save();
    // Push immediately instead of waiting for whatever happens to trigger the next
    // sync. A note added after the session is saved is the part the coach most needs,
    // and it used to sit on one phone indefinitely. Quiet, so it says nothing when
    // sync isn't set up, and safe to pull-then-push now that mergeRecord won't let
    // the store's older copy overwrite what was just typed.
    syncNow(true);
    return true;
  };
  document.querySelectorAll("[data-fbta]").forEach(ta=>{
    ta.addEventListener("input",()=>autoGrow(ta));
    ta.addEventListener("change",()=>{ if(commit(ta)) toast("Note saved"); });
  });
  document.querySelectorAll("[data-fbedit]").forEach(b=>b.onclick=()=>{
    const id=b.dataset.fbedit;
    const wrap=document.querySelector('[data-fbwrap="'+id+'"]');
    const view=document.querySelector('[data-fbview="'+id+'"]');
    const ta=wrap&&wrap.querySelector("textarea");
    if(!wrap||!ta||!view) return;
    if(wrap.hasAttribute("hidden")){
      wrap.removeAttribute("hidden"); view.setAttribute("hidden","");
      autoGrow(ta); ta.focus();
      b.textContent="Done";
    } else {
      if(commit(ta)) toast("Note saved");
      wrap.setAttribute("hidden","");
      const fb=(logById(id)||{}).feedback||"";
      view.innerHTML=esc(fb);
      if(fb) view.removeAttribute("hidden"); else view.setAttribute("hidden","");
      b.textContent=fb?"Edit note":"Add a note";
    }
  });
}
function drawHist(who){
  let logs=[...state.logs].sort((a,b)=> (a.date<b.date?1:a.date>b.date?-1:b.id-a.id));
  if(who!=="all") logs=logs.filter(l=>l.person===who);
  const pc=personSwatch;
  document.getElementById("histList").innerHTML = logs.map(l=>{
    const open = l.id===justSavedId;
    const rows=(l.entries||[]).map(entryDetailHtml).join("");
    const rs=runSummary(l);
    // Design v3 row: the whole row is the button that folds the details open.
    // Delete lives inside the open details, so a scroll can't land on it.
    const dt=new Date(l.date+"T12:00:00");
    const pr=(l.entries||[]).some(e=>e.pr);
    const vol=logVolume(l);
    const meta=[rs, l.difficulty?'difficulty '+l.difficulty+'/10':'', vol?vol.toLocaleString()+' kg':'',
      l.durationSec?fmtDuration(l.durationSec):''].filter(Boolean).map(esc).join(' · ')+garminStatus(l);
    return '<div class="log-item'+(open?' open':'')+'">'
      + '<button type="button" class="log-row" data-toggle="'+l.id+'" aria-expanded="'+open+'">'
      + '<span class="log-date num"><b>'+dt.getDate()+'</b><span>'+esc(dt.toLocaleDateString("en-GB",{month:"short"}))+'</span></span>'
      + '<span class="row-grow"><span class="log-name">'+esc(l.sessionName)+(pr?' '+PR_BADGE:'')
        + ' <span class="pill" data-sw="'+pc(l.person)+'">'+esc(l.person)+'</span></span>'
      + '<span class="ex-meta num log-meta">'+(meta||esc(l.date))+'</span></span>'
      + '<span class="log-chev">'+ico("chevron")+'</span></button>'
      + '<div class="log-detail '+(open?"open":"")+'" id="d'+l.id+'"><table>'
      + (rows||'<tr><td class="ex-meta">No set data</td></tr>')+'</table>'
      + histNoteHtml(l)+garminLine(l)
      + hrZoneBarHtml((l.garmin||{}).hr_zone_secs, l.person)
      + '<div class="row" style="justify-content:flex-end;margin-top:10px"><button class="mini log-del" data-del="'+l.id+'">Delete session</button></div>'
      + '</div></div>';
  }).join("");
  justSavedId=null;
  wireHistNotes();
  document.querySelectorAll("[data-editsets]").forEach(b=>b.onclick=()=>openEditLog(b.dataset.editsets));
  paintUndoSlots();
  document.querySelectorAll("[data-toggle]").forEach(b=>b.onclick=()=>{
    const d=document.getElementById("d"+b.dataset.toggle);
    const open=d.classList.toggle("open");
    b.closest(".log-item").classList.toggle("open", open);
    b.setAttribute("aria-expanded", open);
  });
  document.querySelectorAll("[data-del]").forEach(b=>b.onclick=()=>{
    if(confirm("Delete this session?")){
      // Tombstone, don't just filter - and push it, so the delete reaches the
      // other phone instead of being undone by its next sync.
      tombstoneLog(b.dataset.del); save(); drawHist(who); toast("Deleted"); autoSync();
    }
  });
}

let chart=null;
function chartColors(dark){
  return {tickCol:dark?"#9aa3b2":"#697086", gridCol:dark?"rgba(255,255,255,.09)":"rgba(20,30,55,.08)"};
}
let flexChart=null;
// "82 kg" on its own is a puzzle for a pull-up - show the sum behind a
// bodyweight or assisted best. Empty for a normal loaded exercise.
function loadBreakdown(r){
  if(!r || !r.load || r.bw==null) return "";
  const pct=r.pct||100;
  const own=Math.round(r.bw*(pct/100)*10)/10;
  const part=pct<100;
  const you = part ? pct+"% of you = "+own : String(own);
  const typed=isNaN(r.typed)?0:r.typed;
  let txt;
  if(r.load==="assist") txt = typed>0 ? you+" &minus; "+typed+" assist" : (part?you:"your bodyweight, unassisted");
  else txt = typed>0 ? you+" + "+typed+" added" : (part?you:"your bodyweight");
  return '<div class="ex-meta">'+txt+'</div>';
}
// Progress holds two panes: Lifts (records + the exercise chart) and Body
// (goals, bodyweight, its trend). Body used to be its own bottom-bar tab; it
// moved in here so the fifth slot could go to Session, which had no tab at all
// and was only reachable via Home's "Log it". Stacked into one page it would
// have been a records table, a chart, goals, an entry form, a second chart and
// a list - two and a half phone screens before the bodyweight box you opened it
// for - so they're behind a toggle. Also keeps one Chart.js instance live at a
// time. Resets to Lifts on reload, like the Program tab's chosen session.
let progressPane="lifts";
// The Lifts chart's exercise and metric, kept so a person switch or a visit to another tab
// redraws the same chart. The chart shows both people, so this is not per person.
let progPick={ex:null, metric:"weight"};
const PANE_LABELS={lifts:"Lifts", run:"Run", flex:"Flex", time:"Time", body:"Body", food:"Food"};
// 🏃 Run only joins the toggle once there's running data to put in it, so a
// lifting-only install sees the same two-way toggle it always did rather than a
// third tab of empty cards.
// ⏱ Time joins the toggle only once something has actually been timed, on the
// same rule as 🏃 Run: a pane nobody has data for is never offered, so it can't
// lead to an empty chart. The session timer is optional, so plenty of logs have
// no duration and those sessions simply aren't plotted.
function hasDurationData(){
  return state.logs.some(l=>l && l.durationSec>0);
}
// ---- Coach-proposed program changes ------------------------------------
// The coach can propose a change to the program - "bench press: 4 sets -> 3" -
// and it waits on the exercise in the Program tab until someone ticks it. The
// APP applies it, not a developer: before this, an approved suggestion still
// needed code written for it, so a set count sat wrong for days while the coach
// and the dev chat passed it between them.
//
// Deliberately not automatic. A program change reaches both phones and rewrites
// what they are told to do next session, so it waits for a human tick - the same
// gate as the 💡 suggestions, just moved to where the change actually lands.
function pendingChanges(){
  return (state.programChanges||[]).filter(c=>c && c.status==="pending");
}
function changesForSession(sessionName){
  return pendingChanges().filter(c=> c.session===sessionName);
}
function sessionKeyByName(name){
  return orderedKeys().find(k=> (progOf().sessions[k]||{}).name===name);
}
// What the change would do, in words, for the card and the confirm.
function describeChange(c){
  if(c.op==="remove") return "Remove "+c.exercise;
  if(c.op==="add") return "Add "+c.exercise;
  if(c.op==="move") return "Move "+c.exercise+(c.after ? " after "+c.after : " to the start");
  const bits=[];
  const key=sessionKeyByName(c.session);
  const ex=key ? (progOf().sessions[key].exercises||[]).find(e=>e.name===c.exercise) : null;
  // sets and target are short enough to show both sides. warmup and notes
  // are whole lines of text, and "notes: feet
  // on the bottom edge of the platform, press through the balls of the feet →
  // setting 4, pad at shoulder height" is unreadable on a card. Name the field and
  // show the new value, which is the part being decided.
  const LONG={warmup:"Warm-up sets", notes:"Machine settings", levels:"Levels"};
  if(c.fields && c.fields.restSec!=null){
    const was=ex&&ex.restSec;
    bits.push("rest: "+(was?fmtMmSs(was):"-")+" → "+fmtMmSs(+c.fields.restSec));
  }
  Object.keys(c.fields||{}).forEach(f=>{
    if(f==="restSec") return;
    const was=ex ? ex[f] : undefined;
    if(LONG[f]){ bits.push(LONG[f]+" → "+([].concat(c.fields[f]||[]).join(", ").trim()||"(cleared)")); return; }
    bits.push(f+": "+(was===undefined||was===""?"-":was)+" → "+c.fields[f]);
  });
  return bits.join(" · ") || "No change";
}
// Keep an open draft lined up with the exercise list when a change adds or
// removes one. A draft's entries are indexed by position in the session, so
// removing exercise 2 slides 3 into its place and every set typed after it would
// come back against the wrong movement - silently, since the numbers still look
// plausible. Same splice the today-only ✕ does (see removeTodayExercise).
//
// Both people, not just whoever is looking: formDrafts is keyed person|session,
// and a change to the session touches every draft open against it.
// A move has to carry the draft WITH it, not drop it: the sets already typed
// against that exercise belong to it wherever it ends up. Splice out, splice in.
function moveDraftsForSession(sessionKey, from, to){
  let touched=false;
  Object.keys(formDrafts).forEach(function(dk){
    if(!dk.endsWith("|"+sessionKey)) return;
    const d=formDrafts[dk];
    if(!d || !Array.isArray(d.entries)) return;
    const held=d.entries.splice(from,1)[0];
    d.entries.splice(to,0,held);
    touched=true;
  });
  if(touched) saveDrafts();
}
function shiftDraftsForSession(sessionKey, pos, delta){
  let touched=false;
  Object.keys(formDrafts).forEach(function(dk){
    if(!dk.endsWith("|"+sessionKey)) return;
    const d=formDrafts[dk];
    if(!d || !Array.isArray(d.entries)) return;
    if(delta<0) d.entries.splice(pos,1); else d.entries.splice(pos,0,undefined);
    touched=true;
  });
  if(touched) saveDrafts();
}
function setChangeStatus(c, status){
  c.status=status;
  c[status==="applied"?"appliedAt":"declinedAt"]=new Date().toISOString();
  c.by=state.people[state.activePerson]||"";
}
function applyProgramChange(id){
  const c=(state.programChanges||[]).find(x=>String(x.id)===String(id));
  if(!c || c.status!=="pending") return;
  const key=sessionKeyByName(c.session);
  const sess=key ? progOf().sessions[key] : null;
  if(!sess){ toast("That session isn't in the program any more"); setChangeStatus(c,"declined"); save(); renderEdit(); return; }
  const exs=sess.exercises||(sess.exercises=[]);
  const i=exs.findIndex(e=>e.name===c.exercise);
  if(c.op==="edit"){
    if(i<0){ toast("That exercise isn't in the session any more"); setChangeStatus(c,"declined"); save(); renderEdit(); return; }
    Object.keys(c.fields||{}).forEach(f=>{ if(f!=="notes") exs[i][f]=c.fields[f]; });
  }else if(c.op==="remove"){
    if(i<0){ toast("Already gone"); setChangeStatus(c,"declined"); save(); renderView(); return; }
    exs.splice(i,1);
    shiftDraftsForSession(key, i, -1);
    cleanupSoloGroups(key);
  }else if(c.op==="move"){
    if(i<0){ toast("That exercise isn't in the session any more"); setChangeStatus(c,"declined"); save(); renderView(); return; }
    const held=exs.splice(i,1)[0];
    // c.after is "" for "move to the front", and the name to follow otherwise. It is
    // resolved after the splice, so the index is correct in the shortened list.
    const afterIdx=c.after ? exs.findIndex(e=>e.name===c.after) : -1;
    const to=c.after ? (afterIdx>=0 ? afterIdx+1 : exs.length) : 0;
    exs.splice(to,0,held);
    moveDraftsForSession(key, i, to);
    cleanupSoloGroups(key);
  }else if(c.op==="add"){
    if(i>=0){ toast(c.exercise+" is already in "+c.session); setChangeStatus(c,"declined"); save(); renderView(); return; }
    const def=Object.assign({name:c.exercise, warmup:"", target:"", sets:3,
      cols:["Weight (kg)","Reps"]}, c.fields||{});
    delete def.notes; // settings are the athlete's own, never part of a coach change
    const after=c.after ? exs.findIndex(e=>e.name===c.after) : -1;
    const pos=after>=0 ? after+1 : exs.length;
    exs.splice(pos, 0, def);
    shiftDraftsForSession(key, pos, +1);
  }
  setChangeStatus(c,"applied");
  // saveProgram stamps updatedAt and pushes, so it reaches the other phone - but
  // never mid-workout, mergeInData refuses to adopt a program while a draft is open.
  saveProgram();
  // renderView, not renderEdit: these are reachable from the Session tab now, and
  // renderEdit would paint the Program tab into the view while the tab bar still
  // said Session.
  renderView();
  toast("Applied: "+describeChange(c));
}
function declineProgramChange(id){
  const c=(state.programChanges||[]).find(x=>String(x.id)===String(id));
  if(!c || c.status!=="pending") return;
  setChangeStatus(c,"declined");
  save(); autoSync(); renderView();
  toast("Declined - the coach can see that, and won't re-raise it");
}
// The session the dialog was last considered for, so the re-renders a sync or a
// person switch causes don't keep reopening it. Cleared when you leave the Session
// tab, and a different session is a new visit, so "Later" means "ask me again
// next time I open this session", not "never this app session".
let pcVisit=null;
// Coaching changes used to wait quietly in the Program tab and get missed, so a
// session that has any says so when you open it.
//
// Not while a draft is open. Applying an add or a remove mid-workout re-renders
// the form under half-typed numbers, and a dialog over it is exactly the wrong
// moment to ask - renderLog shows a quiet line instead, and it waits until the
// session is saved.
function maybeShowChangeDialog(sess){
  if(!sess) return;
  const dlg=document.getElementById("pcDlg");
  if(!dlg || dlg.open) return;
  if(formDrafts[draftKey()]) return;
  if(pcVisit===curSession) return;
  pcVisit=curSession;
  const fresh=changesForSession(sess.name);
  if(!fresh.length) return;
  document.getElementById("pcDlgTitle").textContent =
    fresh.length>1 ? "Your coach has "+fresh.length+" changes" : "Your coach has a change";
  document.getElementById("pcDlgSub").textContent =
    "For "+sess.name+". Decide now, or tap Later and it stays in the Program tab.";
  document.getElementById("pcDlgList").innerHTML = fresh.map(changeCardHtml).join("");
  wireChangeButtons();
  dlg.showModal();
}
function wireChangeButtons(){
  document.querySelectorAll("[data-pcapply]").forEach(b=>b.onclick=()=>{
    const dlg=document.getElementById("pcDlg"); if(dlg&&dlg.open) dlg.close();
    applyProgramChange(b.dataset.pcapply);
  });
  document.querySelectorAll("[data-pcdecline]").forEach(b=>b.onclick=()=>{
    const dlg=document.getElementById("pcDlg"); if(dlg&&dlg.open) dlg.close();
    declineProgramChange(b.dataset.pcdecline);
  });
}
function changeCardHtml(c){
  const danger = c.op==="remove";
  return '<div class="pchange'+(danger?' pchange-danger':'')+'">'
    + '<div class="pchange-head">Coach suggests</div>'
    // An edit's description is only its fields ("sets: 3 → 4"), so name the
    // exercise: the card sits at the top of the session, not beside the row.
    + '<div class="pchange-what">'+(["remove","add","move"].indexOf(c.op)<0?esc(c.exercise)+' · ':'')+esc(describeChange(c))+'</div>'
    + (c.why?'<div class="pchange-why">'+esc(c.why)+'</div>':"")
    + (danger?'<div class="pchange-why">Past logs keep this exercise - removing it only stops it being prescribed.</div>':"")
    + '<div class="row" style="gap:6px;margin-top:7px">'
    + '<button class="mini pc-approve" data-pcapply="'+esc(c.id)+'">Approve</button>'
    + '<button class="mini" data-pcdecline="'+esc(c.id)+'">Decline</button>'
    + '</div></div>';
}

// ---- Program edits between people ---------------------------------------
// A program's members edit it straight away. Anyone else's edit, and a session copied across,
// is a record in programChanges - {id, kind:"person"|"copy", programId, from, baseVersion, base,
// proposed, createdAt, status} - that a member accepts or declines. base and proposed hold only
// the sessions that differ, as {sessions:{key:session}, order?}; a session removed is null in
// proposed. Coach changes have no `kind` and keep their own cards.
const editSel={};   // person -> id of the program their Program tab is editing
const editWork={};  // person|programId -> {baseVersion, base, prog, ack}: edits waiting to be sent
function programLabel(prog){
  const m=prog.members.filter(Boolean);
  return prog.name || (m.length ? possessive(m.length>1 ? m.slice(0,-1).join(", ")+" and "+m[m.length-1] : m[0])+" program" : "Program");
}
// The program the Program tab edits for the active person: a member edits the live program, and
// anyone else edits a copy of it that Send turns into a change.
function editTarget(){
  const me=state.people[state.activePerson], live=state.programs[editSel[me]]||progOf(me);
  if(live.members.indexOf(me)>=0) return {live:live, prog:live, direct:true, me:me};
  const key=me+"|"+live.id;
  const work=editWork[key]||(editWork[key]={baseVersion:live.version, base:clone(live), prog:clone(live), ack:null});
  return {live:live, prog:work.prog, direct:false, work:work, key:key, me:me};
}
function editProg(){ return editTarget().prog; }
function saveEdit(){ const t=editTarget(); if(t.direct) saveProgram(t.live); }
// What differs between a program as it was opened and as it is now.
function diffPrograms(base, prog){
  const out={base:{sessions:{}}, proposed:{sessions:{}}};
  Object.keys(base.sessions).concat(Object.keys(prog.sessions).filter(k=>!(k in base.sessions))).forEach(function(k){
    if(sameJson(base.sessions[k], prog.sessions[k])) return;
    if(k in base.sessions) out.base.sessions[k]=clone(base.sessions[k]);
    out.proposed.sessions[k]=k in prog.sessions ? clone(prog.sessions[k]) : null;
  });
  if(!sameJson(base.order, prog.order)){ out.base.order=base.order.slice(); out.proposed.order=prog.order.slice(); }
  return out;
}
// Put a change into a live program. A session goes in only if it is still as the change found
// it, so a session someone else edited meanwhile is left alone and reported as a clash. A copy
// never clashes: each session lands under a key nobody has.
function applyEdit(live, c){
  const prop=c.proposed.sessions, applied=[], clashes=[];
  if(c.kind==="copy"){
    Object.keys(prop).forEach(function(k){
      let key=slugify(prop[k].name), n=2;
      while(live.sessions[key]) key=slugify(prop[k].name)+"-"+(n++);
      live.sessions[key]=clone(prop[k]);
      delete live.sessions[key].person;
      live.order.push(key);
      applied.push(key);
    });
    return {applied:applied, clashes:clashes, orderApplied:false};
  }
  const base=(c.base&&c.base.sessions)||{}, orderBefore=live.order.slice();
  Object.keys(prop).forEach(function(k){
    if(!sameJson(live.sessions[k], base[k])){ clashes.push(k); return; }
    if(prop[k]===null){ delete live.sessions[k]; live.order=live.order.filter(x=>x!==k); }
    else { live.sessions[k]=clone(prop[k]); if(live.order.indexOf(k)<0) live.order.push(k); }
    applied.push(k);
  });
  const orderApplied=!!(c.proposed.order && sameJson(orderBefore, c.base.order));
  if(orderApplied) live.order=c.proposed.order.filter(k=>k in live.sessions).concat(live.order.filter(k=>c.proposed.order.indexOf(k)<0));
  return {applied:applied, clashes:clashes, orderApplied:orderApplied};
}
// One session's change in words: what was added, removed or altered.
function sessionChangeLines(before, after){
  const A=(before&&before.exercises)||[], B=(after&&after.exercises)||[], lines=[];
  const byName=l=>{ const m={}; l.forEach(e=>{ m[e.name]=e; }); return m; }, ma=byName(A), mb=byName(B);
  const val=v=>v==null||v===""?"-":v;
  B.forEach(e=>{ if(!ma[e.name]) lines.push("Adds "+e.name); });
  A.forEach(e=>{ if(!mb[e.name]) lines.push("Removes "+e.name); });
  B.forEach(function(e){
    const o=ma[e.name];
    if(!o || sameJson(o, e)) return;
    const bits=["sets","target","restSec"].filter(f=>o[f]!==e[f]).map(f=>f+" "+val(o[f])+" -> "+val(e[f]));
    lines.push(e.name+": "+(bits.join(", ")||"details changed"));
  });
  if(!lines.length && !sameJson(A.map(e=>e.name), B.map(e=>e.name))) lines.push("Reorders the exercises");
  const strip=s=>{ const o=Object.assign({}, s); delete o.exercises; return o; };
  if(before && after && !sameJson(strip(before), strip(after))) lines.push("Changes the day or notes");
  return lines;
}
function changeSummaryHtml(c){
  const prop=c.proposed.sessions, base=(c.base&&c.base.sessions)||{};
  return Object.keys(prop).map(function(k){
    const after=prop[k], before=base[k];
    const head = c.kind==="copy" ? esc(after.name)+' &middot; '+after.exercises.length+' exercise'+(after.exercises.length===1?'':'s')
      : !after ? 'Removes '+esc(before.name)
      : !before ? 'New session: '+esc(after.name)+' ('+after.exercises.length+' exercise'+(after.exercises.length===1?'':'s')+')'
      : esc(after.name);
    const lines=c.kind==="copy" || !before || !after ? [] : sessionChangeLines(before, after);
    return '<div class="pchange-what">'+head+'</div>'
      + (lines.length ? '<div class="pchange-why">'+lines.map(esc).join('<br>')+'</div>' : '');
  }).join("")
    + (c.proposed.order && c.kind!=="copy" ? '<div class="pchange-why">Changes the order of the sessions</div>' : '');
}
function programEdits(){
  return (state.programChanges||[]).filter(c=>c && (c.kind==="person" || c.kind==="copy") && c.status==="pending");
}
// Waiting for the active person to accept: they are a member of the program it is for.
function editsForMe(){
  const me=state.people[state.activePerson];
  return programEdits().filter(c=>{ const pr=state.programs[c.programId]; return pr && pr.members.indexOf(me)>=0; });
}
function editsFromMe(){
  const me=state.people[state.activePerson];
  return programEdits().filter(c=>c.from===me && state.programs[c.programId]);
}
function editCardHtml(c){
  const live=state.programs[c.programId], moved=c.kind==="person" && live.version!==c.baseVersion;
  const clash=moved ? applyEdit(clone(live), c).clashes.length : 0;
  return '<div class="pchange">'
    + '<div class="pchange-head">'+esc(c.from)+(c.kind==="copy"?' sent a session':' changes the program')+'</div>'
    + changeSummaryHtml(c)
    + (clash ? '<div class="pchange-why">'+clash+(clash===1?' session has':' sessions have')+' changed since, so '+(clash===1?'it stays':'they stay')+' as '+(clash===1?'it is':'they are')+'.</div>' : '')
    + '<div class="row" style="gap:6px;margin-top:7px">'
    + '<button class="mini pc-approve" data-peaccept="'+esc(c.id)+'">Accept</button>'
    + '<button class="mini" data-pedecline="'+esc(c.id)+'">Decline</button>'
    + '</div></div>';
}
// The Accept / Decline cards for the active person, on Home and on the Program tab.
function programEditBannerHtml(){
  const list=editsForMe();
  if(!list.length) return "";
  return '<div class="card coach-card"><div class="sec-title">'+ico("chat")+'Program changes &middot; '+list.length+' waiting</div>'
    + list.map(c=>'<div class="pe-for">'+esc(programLabel(state.programs[c.programId]))+'</div>'+editCardHtml(c)).join("")+'</div>';
}
function sentEditsHtml(){
  return editsFromMe().map(c=>'<div class="card coach-card"><div class="sec-title">'+ico("chat")+'Waiting for '+esc(state.programs[c.programId].members.join(" and "))+' to accept</div>'
    + changeSummaryHtml(c)
    + '<div class="row" style="margin-top:7px"><button class="mini" data-pewithdraw="'+esc(c.id)+'">Withdraw</button></div></div>').join("");
}
function programEditById(id){ return (state.programChanges||[]).find(x=>String(x.id)===String(id)); }
function acceptProgramEdit(id){
  const c=programEditById(id), live=c && state.programs[c.programId];
  if(!c || c.status!=="pending") return;
  if(!live){ setChangeStatus(c, "declined"); save(); renderView(); return; }
  if(draftOnProgram(live.id)){ toast("Save the workout in progress first"); return; }
  const res=applyEdit(live, c), done=res.applied.length>0 || res.orderApplied, left=res.clashes.length;
  setChangeStatus(c, done ? "applied" : "declined");
  if(left) c.clashes=res.clashes;
  if(done) saveProgram(live); else save();
  autoSync();
  renderView();
  toast(!done ? "Nothing could be applied - those sessions changed since"
    : "Accepted"+(left ? ", "+left+(left===1?" session":" sessions")+" left as "+(left===1?"it was":"they were") : ""));
}
function declineProgramEdit(id){
  const c=programEditById(id);
  if(!c || c.status!=="pending") return;
  setChangeStatus(c, "declined"); save(); autoSync(); renderView();
  toast("Declined");
}
function withdrawProgramEdit(id){
  const c=programEditById(id);
  if(!c || c.status!=="pending") return;
  c.status="withdrawn"; c.withdrawnAt=new Date().toISOString(); c.by=state.people[state.activePerson]||"";
  save(); autoSync(); renderView();
  toast("Withdrawn");
}
function wireProgramEditButtons(){
  document.querySelectorAll("[data-peaccept]").forEach(b=>b.onclick=()=>acceptProgramEdit(b.dataset.peaccept));
  document.querySelectorAll("[data-pedecline]").forEach(b=>b.onclick=()=>declineProgramEdit(b.dataset.pedecline));
  document.querySelectorAll("[data-pewithdraw]").forEach(b=>b.onclick=()=>withdrawProgramEdit(b.dataset.pewithdraw));
}
function pushProgramEdit(rec){
  state.programChanges.push(Object.assign({id:"pe-"+Date.now().toString(36)+Math.random().toString(36).slice(2,6),
    from:state.people[state.activePerson], createdAt:new Date().toISOString(), status:"pending"}, rec));
  save(); autoSync();
}
// Send what was changed in a program the active person is not a member of.
function sendProgramEdit(){
  const t=editTarget(); if(t.direct) return;
  const d=diffPrograms(t.work.base, t.prog);
  if(!Object.keys(d.proposed.sessions).length && !d.proposed.order){ toast("Nothing changed"); return; }
  pushProgramEdit({kind:"person", programId:t.live.id, baseVersion:t.work.baseVersion, base:d.base, proposed:d.proposed});
  delete editWork[t.key];
  renderEdit();
  toast("Sent to "+t.live.members.join(" and ")+" for approval");
}
// A session sent to someone else's program: it lands there when they accept.
function sendSessionCopy(sessionKey, person){
  const s=editProg().sessions[sessionKey], to=progOf(person);
  pushProgramEdit({kind:"copy", programId:to.id, baseVersion:to.version, base:{sessions:{}}, proposed:{sessions:{[sessionKey]:clone(s)}}});
  renderEdit();
  toast("Copy of "+s.name+" sent to "+person+" for approval");
}
// The editor's top cards: a program that changed since it was opened, and what is waiting to be accepted.
function programClashHtml(by){
  return '<div class="card coach-card pe-clash"><div class="sec-title">'+ico("chat")+'Changed since you opened it</div>'
    + '<div class="hint" style="margin:0 0 8px">'+esc(by||"Someone")+' changed this program since you opened it.</div>'
    + '<div class="row" style="gap:6px"><button class="mini pc-approve" id="peReload">Reload</button><button class="mini" id="peKeep">Keep mine</button></div></div>';
}
function editHeaderHtml(t){
  let html="";
  if(t.direct && sbClashes[t.live.id]) html+=programClashHtml(sbClashes[t.live.id].updatedBy);
  else if(!t.direct && t.work.baseVersion!==t.live.version && t.work.ack!==t.live.version) html+=programClashHtml(t.live.updatedBy);
  return html+sentEditsHtml();
}
function wireEditHeader(t){
  wireProgramEditButtons();
  const on=(id, fn)=>{ const el=document.getElementById(id); if(el) el.onclick=fn; };
  if(t.direct){ on("peReload", ()=>sbClashReload(t.live.id)); on("peKeep", ()=>sbClashKeep(t.live.id)); return; }
  on("peReload", ()=>{ delete editWork[t.key]; renderEdit(); });
  on("peKeep", ()=>{ t.work.ack=t.live.version; renderEdit(); });
}

function progressPanes(){
  const keys=["lifts"];
  if(hasRunData()) keys.push("run");
  if(hasFlexData()) keys.push("flex");
  if(hasDurationData()) keys.push("time");
  keys.push("body");
  if(hasFoodData(state.people[state.activePerson])) keys.push("food");
  return keys;
}
// Sessions with a duration, oldest first, for one person - optionally just one
// session key. Sessions are compared against themselves: Lower 2 running long is
// a different question from a cardio day being short, and averaging them answers
// neither.
function timedLogsFor(person, sessionKey){
  return state.logs.filter(l=>l && l.person===person && l.durationSec>0
      && (!sessionKey || l.sessionKey===sessionKey))
    .slice().sort((a,b)=> a.date<b.date?-1: a.date>b.date?1:0);
}
let timeSession="";           // "" = every session
let flexTest="";              // which flexibility test the ladder chart is showing
// ---- Flexibility ------------------------------------------------------------
// Tests are logged in centimetres and read as a ladder: every rung you have
// measured, where it sits now, and which way it has moved since the first time.
// The method this follows says the lowest rung is the only thing worth training,
// so the job of the table is to make the low one findable - not to celebrate the
// high ones.
function hasFlexData(){
  return state.logs.some(l=>l && (l.entries||[]).some(e=>isFlexTest(e)));
}
// One rung per test name, oldest measurement first. A per-side test puts both
// sides in one entry as two rows; the ladder reports the WORSE side, because
// that is the side actually limiting the skill.
function flexHistory(person){
  const byName={}, order=[];
  state.logs.filter(l=>l.person===person).slice().sort((a,b)=>a.date<b.date?-1:1)
    .forEach(l=>(l.entries||[]).forEach(e=>{
      if(!isFlexTest(e)) return;
      const vals=(e.rows||[]).map(r=>parseFloat(r[0])).filter(v=>!isNaN(v));
      if(!vals.length) return;
      const higher=flexBetterHigher(e);
      const v=higher?Math.min.apply(null,vals):Math.max.apply(null,vals);
      if(!byName[e.name]){ byName[e.name]={name:e.name,higher:higher,pts:[]}; order.push(e.name); }
      const rung=byName[e.name];
      rung.higher=higher; // the newest log wins if the flag was added later
      rung.pts.push({date:l.date,v:v});
    }));
  // Insertion order, not alphabetical: entries are saved in program order, so
  // this keeps the tests for one skill next to each other in the ladder.
  return order.map(n=>byName[n]);
}
// The lowest rung is the coach's call, not something the app can work out:
// centimetres on a pancake and on a knee-to-wall are not the same unit of
// "stuck". So it is written per skill by write_coaching (coaching[p].lowestRung
// = {skill: {test, why}}) and this only maps it onto the ladder: test name ->
// the skills it is currently limiting.
function flexLowestRungs(p){
  const lr=coachOf(p).lowestRung||{};
  const byTest={}, lines=[];
  Object.keys(lr).forEach(function(skill){
    const r=lr[skill]; if(!r || !r.test) return;
    (byTest[r.test]=byTest[r.test]||[]).push(skill);
    lines.push({skill:skill, test:r.test, why:r.why||""});
  });
  return {byTest:byTest, lines:lines};
}
function renderFlex(){
  const p=state.people[state.activePerson];
  const hist=flexHistory(p);
  const rungs=flexLowestRungs(p);
  const names=hist.map(h=>h.name);
  // A test can go away under you when the active person changes, the same way
  // timeSession can - see renderTime.
  if(flexTest && names.indexOf(flexTest)<0) flexTest="";
  if(!flexTest && names.length) flexTest=names[0];
  let html=progressTabsHtml();
  if(!hist.length){
    html+='<div class="card empty">No flexibility tests logged for '+esc(p)+' yet.<br>'
      + 'Run the <b>Mobility assessment</b> session and your ladder appears here.</div>';
    document.getElementById("view").innerHTML=html;
    wirePaneToggle();
    return;
  }
  html+='<div class="card"><div class="sec-title">'+ico("trend")+'Flexibility ladder · '+esc(p)+'</div>'
    + '<div class="hint" style="margin-bottom:10px">Your lowest rung is what limits the skill - '
    + 'that is the one to train, not whichever stretch you feel the most. A test done on both '
    + 'sides reports the worse side.</div>'
    + '<div class="sets-wrap"><table class="rec"><thead><tr><th>Test</th><th>Now</th>'
    + '<th>Change</th><th>Measured</th></tr></thead><tbody>'
    + hist.map(function(h){
        const first=h.pts[0], last=h.pts[h.pts.length-1];
        const d=Math.round((last.v-first.v)*10)/10;
        const better=h.higher? d>0 : d<0;
        let change;
        if(h.pts.length<2) change='<span class="ex-meta">baseline</span>';
        else if(d===0) change='<span class="ex-meta">no change</span>';
        else change='<span style="color:var('+(better?"--good":"--bad")+')">'
          + (d>0?"&#9650;":"&#9660;")+Math.abs(d)+' cm</span>';
        const skills=rungs.byTest[h.name];
        // The tag gets a full-width line of its own under the row: inside the Test
        // cell it widened that column and pushed the table into a sideways scroll.
        return '<tr><td>'+esc(h.name)
          + (h.higher?' <span class="ex-meta">(higher is better)</span>':"")
          + '</td><td class="num"><b>'+(Math.round(last.v*10)/10)+'</b> cm</td><td class="num">'+change
          + '</td><td class="ex-meta">'+relTime(last.date)+'</td></tr>'
          + (skills?'<tr class="rung-tag"><td colspan="4"><span class="pr-badge">LOWEST RUNG</span> '
              + '<span class="ex-meta">'+skills.map(esc).join(" · ")+'</span></td></tr>':"");
      }).join("")
    + '</tbody></table></div>'
    + (rungs.lines.length?'<div class="rung-why">'+rungs.lines.map(r=>
        '<div><b>'+esc(r.skill)+'</b> - '+esc(r.test)+(r.why?': <span class="ex-meta">'+esc(r.why)+'</span>':"")+'</div>').join("")
      + '</div>':"")
    + '</div>';
  html+='<div class="card">'
    + '<div class="row" style="margin-bottom:12px">'
    + '<label class="fld grow" style="max-width:280px">Test<select id="flexTest">'
    + names.map(n=>'<option'+(n===flexTest?' selected':'')+'>'+esc(n)+'</option>').join("")
    + '</select></label></div>'
    + '<div class="hint" style="margin-bottom:10px">Both people, every time you have measured it.</div>'
    + '<div class="chart-box"><canvas id="flexChart"></canvas></div></div>';
  document.getElementById("view").innerHTML=html;
  wirePaneToggle();
  document.getElementById("flexTest").onchange=e=>{ flexTest=e.target.value; renderFlex(); };
  drawFlexChart();
}
function drawFlexChart(){
  const dark=document.documentElement.getAttribute("data-theme")==="dark";
  const series=state.people.map(function(p,i){
    const h=flexHistory(p).filter(x=>x.name===flexTest)[0];
    return {label:p, data:(h?h.pts:[]).map(pt=>({x:pt.date,y:Math.round(pt.v*10)/10})),
      borderColor:swatchColor(state.colors[i],dark),backgroundColor:swatchColor(state.colors[i],dark),
      tension:.25,spanGaps:true};
  });
  if(flexChart) flexChart.destroy();
  const {tickCol, gridCol}=chartColors(dark);
  flexChart=new Chart(document.getElementById("flexChart"),{
    type:"line", data:{datasets:series},
    options:{responsive:true,maintainAspectRatio:false,parsing:false,
      scales:{x:{type:"category",labels:[...new Set(state.logs.map(l=>l.date))].sort(),
          ticks:{color:tickCol},grid:{color:gridCol}},
        y:{beginAtZero:false,title:{display:true,text:"cm",color:tickCol},
          ticks:{color:tickCol},grid:{color:gridCol}}},
      plugins:{legend:{position:"top",labels:{color:tickCol}}}}
  });
}
function renderTime(){
  const p=state.people[state.activePerson];
  // Only offer sessions this person has actually timed, so the picker can't
  // select an empty chart.
  const keys=[...new Set(timedLogsFor(p).map(l=>l.sessionKey))]
    .filter(k=>progOf().sessions[k]);
  if(timeSession && keys.indexOf(timeSession)<0) timeSession="";
  const logs=timedLogsFor(p, timeSession);
  const mins=logs.map(l=>l.durationSec/60);
  const avg=mins.length? mins.reduce((a,b)=>a+b,0)/mins.length : 0;
  const last=logs.length? logs[logs.length-1] : null;
  // Against the average rather than the previous session: one long session is
  // noise, a drift away from your own norm is the thing worth seeing.
  const delta=last? (last.durationSec/60 - avg) : 0;
  let html=progressTabsHtml()
    + '<div class="card">'
    + '<div class="row" style="margin-bottom:12px">'
    + '<label class="fld grow">Session<select id="timeSession">'
    + '<option value=""'+(timeSession?"":" selected")+'>All sessions</option>'
    + keys.map(k=>'<option value="'+esc(k)+'"'+(k===timeSession?' selected':'')+'>'
        + esc(progOf().sessions[k].name)+'</option>').join("")
    + '</select></label></div>'
    + '<div class="hint" style="margin-bottom:10px">How long each session took, for both people. '
    + 'Only sessions you ran the timer on appear.</div>'
    + '<div class="chart-box"><canvas id="timeChart"></canvas></div></div>';
  if(logs.length){
    // The same 2x2 tiles as Home (design v3).
    html+='<div class="tiles home-tiles">'
      + '<div class="tile"><div class="big">'+fmtDuration(avg*60)+'</div><div class="lbl">average</div></div>'
      + '<div class="tile"><div class="big">'+fmtDuration(last.durationSec)+'</div><div class="lbl">last'
        + (Math.abs(delta)>=1? ' <span style="color:var('+(delta<0?"--good":"--bad")+')">'
            +(delta<0?"▼":"▲")+Math.round(Math.abs(delta))+'m</span>' : "")+'</div></div>'
      + '<div class="tile"><div class="big">'+fmtDuration(Math.max.apply(null,mins)*60)+'</div><div class="lbl">longest</div></div>'
      + '<div class="tile"><div class="big">'+logs.length+'</div><div class="lbl">timed</div></div>'
      + '</div>'
      + '<div class="card"><div class="sec-title">'+ico("clock")+'Sessions · '+esc(p)+'</div>'
      + logs.slice().reverse().map(l=>'<div class="hist-entry"><div class="ex-meta">'
          + esc(l.sessionName)+' &middot; '+relTime(l.date)+'</div><div class="num">'
          + fmtDuration(l.durationSec)
          + (logVolume(l)? ' &middot; '+logVolume(l).toLocaleString()+' kg' : "")
          + (l.difficulty? ' &middot; difficulty '+l.difficulty+'/10' : "")
          + '</div></div>').join("")
      + '</div>';
  } else {
    html+='<div class="card empty">No timed sessions for '+esc(p)+' yet. '
      + 'Start the timer at the top of the Session tab and it\'s saved with the session.</div>';
  }
  document.getElementById("view").innerHTML=html;
  wirePaneToggle();
  document.getElementById("timeSession").onchange=e=>{ timeSession=e.target.value; renderTime(); };
  drawTimeChart();
}
function drawTimeChart(){
  const dark=document.documentElement.getAttribute("data-theme")==="dark";
  const series=state.people.map((p,i)=>({
    label:p,
    data:timedLogsFor(p, timeSession).map(l=>({x:l.date, y:+(l.durationSec/60).toFixed(1)})),
    borderColor:swatchColor(state.colors[i],dark),
    backgroundColor:swatchColor(state.colors[i],dark), tension:.25, spanGaps:true}));
  if(chart) chart.destroy();
  const {tickCol, gridCol}=chartColors(dark);
  const labels=[...new Set(state.people.flatMap(p=>timedLogsFor(p, timeSession).map(l=>l.date)))].sort();
  chart=new Chart(document.getElementById("timeChart"),{
    type:"line", data:{datasets:series},
    options:{responsive:true,maintainAspectRatio:false,parsing:false,
      scales:{x:{type:"category",labels:labels,ticks:{color:tickCol},grid:{color:gridCol}},
        y:{beginAtZero:true,title:{display:true,text:"minutes",color:tickCol},
          ticks:{color:tickCol},grid:{color:gridCol}}},
      plugins:{legend:{position:"top",labels:{color:tickCol}},
        tooltip:{callbacks:{label:c=>c.dataset.label+": "+fmtDuration(c.parsed.y*60)}}}}
  });
}
function progressTabsHtml(){
  return '<div class="card pane-card"><div class="ptoggle pane-toggle">'
    + progressPanes().map(k=>'<button type="button" data-pane="'+k+'"'
        + (progressPane===k?' class="active"':'')+'>'+PANE_LABELS[k]+'</button>').join("")
    + '</div></div>';
}
function wirePaneToggle(){
  document.querySelectorAll("[data-pane]").forEach(b=>b.onclick=()=>{
    if(progressPane===b.dataset.pane) return;
    progressPane=b.dataset.pane;
    renderProgress();
  });
}
function renderProgress(){
  // A pane can go away under you: the Run one disappears if the last run is
  // deleted, and progressPane is remembered across renders.
  if(progressPanes().indexOf(progressPane)<0) progressPane="lifts";
  if(progressPane==="body") return renderBody();
  if(progressPane==="run") return renderRun();
  if(progressPane==="flex") return renderFlex();
  if(progressPane==="time") return renderTime();
  if(progressPane==="food") return renderFood();
  // Centimetres, not kilograms: these chart in the Flexibility pane instead.
  const allEx=[...new Set(state.logs.flatMap(l=>(l.entries||[]).filter(e=>!isFlexTest(e)).map(e=>e.name)))].sort();
  if(!allEx.length){
    document.getElementById("view").innerHTML=progressTabsHtml()
      +'<div class="card empty">Log a few sessions and your progress charts will appear here.</div>';
    wirePaneToggle();
    return;
  }
  const p=state.people[state.activePerson];
  const pc = personSwatch(p);
  const recs=personRecords(p);
  const recNames=Object.keys(recs).sort();
  // Design v3: pickers, the selected person's current number, the chart, then
  // Records. Reps fold into Best ("80 × 8"); a best set in the last 14 days is
  // picked out in PR gold.
  let recTable;
  if(recNames.length){
    recTable='<div class="sets-wrap"><table class="rec"><thead><tr><th>Exercise</th><th>Best</th><th>e1RM</th><th>When</th></tr></thead><tbody>'
      + recNames.map(function(n){ const r=recs[n]; const e=r.level ? NaN : epley(r.kg, r.reps);
          const recent=daysAgo(r.date)<=14;
          const bestCell=r.level ? '<b>'+esc(levelText(r.level, r.kg, r.reps))+'</b>'
            : '<b>'+(Math.round(r.kg*10)/10)+'</b>'+(r.reps!=null?' × '+r.reps:'')+loadBreakdown(r);
          return '<tr'+(recent?' class="rec-new"':'')+'><td>'+esc(n)+'</td><td class="num">'+bestCell+'</td>'
            + '<td class="num">'+(isNaN(e)?"–":Math.round(e))+'</td><td class="ex-meta num" title="'+esc(r.date)+'">'+relShort(r.date)+'</td></tr>'; }).join("")
      + '</tbody></table></div>';
  } else {
    recTable='<div class="hint">No lifting bests for '+esc(p)+' yet.</div>';
  }
  document.getElementById("view").innerHTML=progressTabsHtml()
    + '<div class="card">'
    + '<div class="sess-pick" style="margin-bottom:12px">'
    + '<label class="fld">Exercise<select id="progEx">'
    + allEx.map(n=>'<option>'+esc(n)+'</option>').join("")+'</select></label>'
    + '<label class="fld">Metric<select id="progMetric"><option value="weight">Top set</option><option value="e1rm">Est. 1RM</option></select></label></div>'
    + '<div id="progBig" class="big-stat"></div>'
    + '<div class="chart-box" style="height:240px"><canvas id="progChart"></canvas></div>'
    + '<div class="hint">Per session, for both people. Warm-up sets are excluded.</div></div>'
    + '<div class="card">'
    + '<div class="sec-title">'+ico("flag")+'Records · '+esc(p)+' <span class="pill" data-sw="'+pc+'">current bests</span></div>'
    + recTable + '</div>';
  wirePaneToggle();
  const exSel=document.getElementById("progEx"), metricSel=document.getElementById("progMetric");
  if(allEx.indexOf(progPick.ex)>=0) exSel.value=progPick.ex;
  metricSel.value=progPick.metric;
  exSel.onchange=metricSel.onchange=()=>{ progPick={ex:exSel.value, metric:metricSel.value}; drawChart(); };
  drawChart();
}
function drawChart(){
  const name=document.getElementById("progEx").value;
  const metric=(document.getElementById("progMetric")||{}).value||"weight";
  const dark=document.documentElement.getAttribute("data-theme")==="dark";
  const series=state.people.map((p,i)=>{
    const pts=state.logs.filter(l=>l.person===p)
      .map(l=>{ const e=(l.entries||[]).find(x=>x.name===name); if(!e) return null;
        const vals=[];
        workRows(e).forEach(r=>{ const w=setLoad(e, r[0], p, l.date); if(isNaN(w)) return;
          if(metric==="e1rm"){ const v=epley(w,parseInt(r[1],10)); if(!isNaN(v)) vals.push(v); } else vals.push(w); });
        if(!vals.length) return null; return {x:l.date,y:Math.round(Math.max.apply(null,vals)*10)/10}; })
      .filter(Boolean).sort((a,b)=>a.x<b.x?-1:1);
    return {label:p,data:pts,borderColor:swatchColor(state.colors[i],dark),
      backgroundColor:swatchColor(state.colors[i],dark),tension:.25,spanGaps:true};
  });
  // The big number: the selected person's latest value, and how far it has moved
  // since their first time on this exercise.
  const big=document.getElementById("progBig");
  if(big){
    const mine=(series[state.activePerson]||{}).data||[];
    if(mine.length){
      const lastP=mine[mine.length-1], d=Math.round((lastP.y-mine[0].y)*10)/10;
      big.innerHTML='<b class="num">'+lastP.y+'<small> kg</small></b>'
        + '<span>'+(metric==="e1rm"?"est. 1RM":"top set")+' · '+esc(relTime(lastP.x))
        + (mine.length>1&&d?' · <i class="'+(d>0?'up':'down')+'">'+(d>0?'▲ ':'▼ ')+Math.abs(d)+' kg</i> since '+esc(mine[0].x):'')+'</span>';
    } else big.innerHTML='<span>No sets for '+esc(state.people[state.activePerson])+' on this one yet.</span>';
  }
  if(chart) chart.destroy();
  const {tickCol, gridCol}=chartColors(dark);
  chart=new Chart(document.getElementById("progChart"),{
    type:"line", data:{datasets:series},
    options:{responsive:true,maintainAspectRatio:false,parsing:false,
      scales:{x:{type:"category",labels:[...new Set(state.logs.map(l=>l.date))].sort(),
          ticks:{color:tickCol},grid:{color:gridCol}},
        y:{beginAtZero:false,title:{display:true,text:metric==="e1rm"?"Est. 1RM (kg)":"Top-set weight",color:tickCol},
          ticks:{color:tickCol},grid:{color:gridCol}}},
      plugins:{legend:{position:"top",labels:{color:tickCol}}}}
  });
}

// ---------------------------------------------------------------- Progress ▸ 🏃 Run
// Everything here is gated on data existing, not on Garmin being configured: a
// person who types their runs in by hand gets the pace chart and the session list,
// and every Garmin-only metric drops out of the picker on its own. An install with
// no running at all never sees the pane (see hasRunData) - the toggle stays two-way,
// exactly as it was.
function hasRunData(){
  return state.logs.some(l=>l && ((l.entries||[]).some(e=>isRunning(e)||isIntervalEntry(e, l.person)) || l.garmin));
}
function runLogsFor(person){
  return state.logs.filter(l=>l && l.person===person
      && ((l.entries||[]).some(e=>isRunning(e)||isIntervalEntry(e, person)) || l.garmin))
    .slice().sort((a,b)=> a.date<b.date?-1: a.date>b.date?1:0);
}
// The per-rep block mcp-garmin derives from Garmin's run/walk splits, and the trend
// numbers computed from it. Absent on a steady run, and on anything logged by hand.
function repsOf(l){ return ((l&&l.garmin)||{}).reps || null; }
function repDerivedOf(l){ return (repsOf(l)||{}).derived || {}; }
// Fastest pace in a session, in SECONDS per km, so it can be plotted. Mirrors what
// bestPaceFromEntry and bestSpeedFromEntry show as text: a distance+time run uses
// its quickest split, an interval piece converts its hardest km/h. Per-rep speed
// from the watch is only used when nothing was typed, matching how the stored data
// treats the two.
function bestPaceSec(l){
  const run=(l.entries||[]).find(e=>isRunning(e));
  if(run){
    const di=colIndex(run,/dist/i), ti=colIndex(run,/time/i);
    let best=null;
    if(di>=0&&ti>=0) (run.rows||[]).forEach(r=>{
      const km=parseFloat(r[di]), sec=parseClock(r[ti]);
      if(isNaN(km)||km<=0||sec==null||sec<=0) return;
      const p=sec/km; if(best==null||p<best) best=p;
    });
    if(best!=null) return Math.round(best);
  }
  const iv=(l.entries||[]).find(e=>isIntervalEntry(e, l.person));
  if(iv && iv.cols && /km\s*\/\s*h/i.test(String(iv.cols[0]))){
    let top=null;
    (iv.rows||[]).forEach(r=>{ const v=parseFloat(r&&r[0]); if(!isNaN(v)&&v>0&&(top==null||v>top)) top=v; });
    if(top!=null) return Math.round(3600/top);
  }
  const d=repDerivedOf(l);
  if(d.kmh_best) return Math.round(3600/d.kmh_best);
  return null;
}
// Each entry: how to read the number off a session, and how to label it. `reverse`
// flips the axis so "better" is always up - for pace, lower is faster.
const RUN_METRICS={
  pace:{label:"Best pace", axis:"Pace per km", reverse:true, pace:true, pick:bestPaceSec},
  avg_hr:{label:"Average HR", axis:"bpm", pick:l=>(l.garmin||{}).avg_hr},
  ef:{label:"Efficiency (pace per beat)", axis:"m/min per bpm", pick:l=>((l.garmin||{}).efficiency||{}).ef},
  drift:{label:"Cardiac drift", axis:"bpm, first rep to last", reverse:true, pick:l=>repDerivedOf(l).drift_bpm},
  // Drift WITHIN one sustained effort, kept apart from the rep-to-rep one above -
  // same units, different measurement, and a session only ever has one of them.
  // A time trial has no reps to compare, so this is the only drift it can show.
  effort_drift:{label:"Drift across one effort", axis:"bpm, first half to second", reverse:true, pick:l=>((l.garmin||{}).effort_drift||{}).drift_bpm},
  recovery:{label:"HR recovery", axis:"bpm dropped between reps", pick:l=>repDerivedOf(l).hr_recovery_bpm},
  consistency:{label:"Rep consistency", axis:"% spread (lower is even)", reverse:true, pick:l=>repDerivedOf(l).consistency_pct},
  cadence:{label:"Cadence", axis:"steps per minute", pick:l=>(l.garmin||{}).cadence_spm},
  stride:{label:"Stride length", axis:"cm", pick:l=>(l.garmin||{}).stride_length_cm},
  gct:{label:"Ground contact", axis:"ms", reverse:true, pick:l=>(l.garmin||{}).ground_contact_ms},
  power:{label:"Average power", axis:"watts", pick:l=>(l.garmin||{}).avg_power_w},
  load:{label:"Training load", axis:"Garmin training load", pick:l=>(l.garmin||{}).training_load},
  watch_rpe:{label:"Effort you reported", axis:"RPE 1-10, from the watch", reverse:true, pick:l=>(l.garmin||{}).watch_rpe}
};
// Only offer a metric somebody actually has data for, so the picker never leads to
// an empty chart. Pace stays regardless - it's the one metric a hand-typed run has.
function runMetricKeys(){
  return Object.keys(RUN_METRICS).filter(k=> k==="pace"
    || state.people.some(p=> runLogsFor(p).some(l=> RUN_METRICS[k].pick(l)!=null)));
}
let runMetric="pace";
function renderRun(){
  const p=state.people[state.activePerson];
  const logs=runLogsFor(p);
  const keys=runMetricKeys();
  if(runMetric!=="pace" && keys.indexOf(runMetric)<0) runMetric="pace";
  let html=progressTabsHtml()+fiveKCardHtml(p);
  html+='<div class="card">'
    + '<div class="row" style="margin-bottom:12px">'
    + '<label class="fld grow" style="max-width:280px">Trend<select id="runMetric">'
    + keys.map(k=>'<option value="'+k+'"'+(k===runMetric?' selected':'')+'>'+esc(RUN_METRICS[k].label)+'</option>').join("")
    + '</select></label></div>'
    + '<div class="hint" style="margin-bottom:10px">Per session, for both people. '+esc(RUN_METRICS[runMetric].axis)+'.</div>'
    + '<div class="chart-box"><canvas id="runChart"></canvas></div></div>';
  if(logs.length){
    html+='<div class="card"><div class="sec-title">'+ico("run")+'Sessions · '+esc(p)
      + ' <span class="pill" data-sw="'+personSwatch(p)+'">'+logs.length+'</span></div>'
      + logs.slice().reverse().map(runSessionHtml).join("")+'</div>';
  } else {
    html+='<div class="card empty">No runs logged for '+esc(p)+' yet.</div>';
  }
  document.getElementById("view").innerHTML=html;
  wirePaneToggle();
  document.getElementById("runMetric").onchange=e=>{ runMetric=e.target.value; renderRun(); };
  drawRunChart();
}
function runSessionHtml(l){
  const run=(l.entries||[]).find(e=>isRunning(e));
  const bits=[];
  const summary=run?runSummaryFromEntry(run, l.garmin):"";
  if(summary) bits.push(summary);
  else {
    const iv=(l.entries||[]).find(e=>isIntervalEntry(e, l.person));
    const s=iv?bestSpeedFromEntry(iv):"";
    if(s) bits.push("best "+s);
  }
  // The drift/recovery/spread numbers deliberately aren't repeated here - they're
  // already on garminLine's "reps on the watch" line, which History shows too.
  return '<div class="ex" style="margin-bottom:8px"><div class="ex-head"><div>'
    + '<b>'+esc(l.sessionName||"Run")+'</b>'
    + '<div class="ex-meta num">'+esc(l.date)+' · '+relTime(l.date)
    + (bits.length?' · '+esc(bits.join(" · ")):"")+garminStatus(l)+'</div></div></div>'
    + garminLine(l)+hrZoneBarHtml((l.garmin||{}).hr_zone_secs, l.person)+repTableHtml(l)+'</div>';
}
// The reps as they were actually run. Columns appear only when the watch recorded
// them, so a watch with no power or ground contact gets a narrower table
// rather than a row of blanks.
function repTableHtml(l){
  const reps=repsOf(l); if(!reps||!(reps.reps||[]).length||!featOn(l.person, "garmin")) return "";
  const rows=reps.reps;
  const hasPwr=rows.some(r=>r.power_w!=null), hasCad=rows.some(r=>r.cadence_spm!=null);
  const hasRec=rows.some(r=>r.recovery_sec!=null);
  return '<div class="sets-wrap" style="margin-top:6px"><table class="sets reps"><thead><tr>'
    + '<th>Rep</th><th>Dist</th><th>Time</th><th>Pace</th><th>HR avg</th><th>HR max</th>'
    + (hasCad?'<th>Cad</th>':'')+(hasPwr?'<th>W</th>':'')
    + (hasRec?'<th>Recovery</th>':'')+'</tr></thead><tbody>'
    + rows.map(r=>'<tr><td><b>'+r.n+'</b></td><td>'+(r.dist_m!=null?r.dist_m+" m":"–")+'</td>'
        + '<td>'+(r.sec!=null?fmtMmSs(r.sec):"–")+'</td>'
        + '<td>'+(r.pace?esc(r.pace)+"/km":"–")+(r.kmh!=null?'<div class="ex-meta">'+r.kmh+' km/h</div>':"")+'</td>'
        + '<td>'+(r.avg_hr!=null?r.avg_hr:"–")+'</td><td>'+(r.max_hr!=null?r.max_hr:"–")+'</td>'
        + (hasCad?'<td>'+(r.cadence_spm!=null?r.cadence_spm:"–")+'</td>':'')
        + (hasPwr?'<td>'+(r.power_w!=null?r.power_w:"–")+'</td>':'')
        + (hasRec?'<td>'+(r.recovery_sec!=null?fmtMmSs(r.recovery_sec):"–")
            + (r.hr_drop!=null?'<div class="ex-meta">HR −'+r.hr_drop+'</div>':"")+'</td>':'')
        + '</tr>').join("")
    + '</tbody></table></div>'
    + '<div class="hint" style="margin-top:4px">Read off the watch. '
    + 'Speed is each rep\'s average, so it sits a little under the belt setting.</div>';
}
function drawRunChart(){
  const m=RUN_METRICS[runMetric];
  const dark=document.documentElement.getAttribute("data-theme")==="dark";
  const series=state.people.map((p,i)=>{
    const pts=runLogsFor(p).map(l=>{ const v=m.pick(l); return v==null?null:{x:l.date,y:v}; })
      .filter(Boolean);
    return {label:p,data:pts,borderColor:swatchColor(state.colors[i],dark),
      backgroundColor:swatchColor(state.colors[i],dark),tension:.25,spanGaps:true};
  });
  if(chart) chart.destroy();
  const {tickCol, gridCol}=chartColors(dark);
  const labels=[...new Set(state.people.flatMap(p=>runLogsFor(p).map(l=>l.date)))].sort();
  chart=new Chart(document.getElementById("runChart"),{
    type:"line", data:{datasets:series},
    options:{responsive:true,maintainAspectRatio:false,parsing:false,
      scales:{x:{type:"category",labels:labels,ticks:{color:tickCol},grid:{color:gridCol}},
        y:{beginAtZero:false,reverse:!!m.reverse,
          title:{display:true,text:m.axis,color:tickCol},
          ticks:{color:tickCol,callback:v=>m.pace?fmtPace(v/60):v},grid:{color:gridCol}}},
      plugins:{legend:{position:"top",labels:{color:tickCol}},
        tooltip:{callbacks:{label:c=>c.dataset.label+": "
          +(m.pace?fmtPace(c.parsed.y/60)+"/km":c.parsed.y)}}}}
  });
}

function bwFor(person){
  return bwIndex[person] || (bwIndex[person]=state.bodyweights.filter(b=>b.person===person)
    .sort((a,b)=> a.date<b.date?-1: a.date>b.date?1:0));
}
function latestBw(person){ const a=bwFor(person); return a.length? a[a.length-1] : null; }
// Add or replace a person's bodyweight for a date; keeps weights[] (the
// "current" value shown in the header/settings) in sync with the newest entry.
// Every local add or edit is stamped, so it beats an older copy on the next sync.
function addBodyweight(person, date, kg){
  if(isNaN(kg)) return;
  clearCaches();
  const existing=state.bodyweights.find(b=>b.person===person && b.date===date);
  if(existing){ existing.kg=kg; existing.updatedAt=Date.now(); }
  else state.bodyweights.push({person, date, kg, updatedAt:Date.now()});
  syncWeightFromBw(person);
}
function syncWeightFromBw(person){
  const pi=state.people.indexOf(person);
  if(pi>=0){ const lb=latestBw(person); if(lb) state.weights[pi]=String(lb.kg); }
}
// Merge one incoming bodyweight row (sync or file import). Identity is person+date;
// the conflict rule is the one logs and meals use (mergeRecord): the newer `updatedAt`
// wins, and unknown fields - the Home Hub's included - are kept rather than dropped.
// Rows from before stamping carry none and count as 0, so any stamped edit beats them.
function mergeBodyweight(b){
  const inc=Object.assign({}, b, {kg:parseFloat(b.kg)});
  if(bwIsDeleted(inc)) return;
  clearCaches();
  const existing=state.bodyweights.find(x=>x.person===inc.person && x.date===inc.date);
  if(existing) mergeRecord(existing, inc); else state.bodyweights.push(inc);
  syncWeightFromBw(inc.person);
}
// Tolerant CSV parse: split on comma/semicolon/tab, honouring simple quotes.
function parseCsv(text){
  return text.replace(/\r/g,"").split("\n").filter(l=>l.trim()!=="").map(line=>{
    const out=[]; let cur="", q=false;
    for(let i=0;i<line.length;i++){
      const c=line[i];
      if(q){ if(c==='"'){ if(line[i+1]==='"'){cur+='"';i++;} else q=false; } else cur+=c; }
      else if(c==='"') q=true;
      else if(c===","||c===";"||c==="\t"){ out.push(cur); cur=""; }
      else cur+=c;
    }
    out.push(cur);
    return out.map(s=>s.trim());
  });
}
function parseAnyDate(s){
  s=String(s).trim(); if(!s) return null;
  let m=s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/); // ISO-ish
  if(m) return m[1]+"-"+("0"+m[2]).slice(-2)+"-"+("0"+m[3]).slice(-2);
  m=s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/); // D/M/Y or M/D/Y - assume D/M/Y
  if(m){ let d=+m[1], mo=+m[2]; if(d>12){/*keep*/} else if(mo>12){ const t=d;d=mo;mo=t; }
    return m[3]+"-"+("0"+mo).slice(-2)+"-"+("0"+d).slice(-2); }
  const t=new Date(s); if(!isNaN(t)) return t.toISOString().slice(0,10);
  return null;
}
// Import a bodyweight CSV (e.g. from the 1byone Health app export). Auto-detects
// the date and weight columns from the header; converts lb→kg if the header says so.
function importBodyweightCsv(text, person){
  const rows=parseCsv(text);
  if(!rows.length) return {added:0, msg:"Empty file"};
  const header=rows[0].map(h=>h.toLowerCase());
  let di=header.findIndex(h=>/date|time|day/.test(h));
  let wi=header.findIndex(h=>/weight|mass|\bkg\b|\blb\b|lbs|pounds/.test(h));
  let start=1;
  if(di<0 || wi<0){ // no recognisable header - assume col0=date, col1=weight, no header
    di=0; wi=1; start=0;
  }
  const isLb=wi>=0 && /lb|pound/.test(header[wi]||"");
  let added=0;
  for(let r=start;r<rows.length;r++){
    const cells=rows[r]; if(!cells || cells.length<=Math.max(di,wi)) continue;
    const date=parseAnyDate(cells[di]);
    let kg=parseFloat(String(cells[wi]).replace(/[^\d.]/g,""));
    if(!date || isNaN(kg)) continue;
    if(isLb) kg=Math.round(kg*0.453592*10)/10;
    addBodyweight(person, date, kg); added++;
  }
  return {added, msg: added? added+" entries imported" : "No date+weight rows found"};
}

let bwChart=null;
function renderBody(){
  const p=state.people[state.activePerson];
  const hist=bwFor(p).slice().reverse(); // newest first for the list
  const latest=latestBw(p);
  const pc = personSwatch(p);
  const goal=(state.goals&&state.goals[state.activePerson])||"";
  const on=featOn(p, "body");
  // Body is the second pane of the Progress tab, so it carries the same toggle.
  // Reached directly (Home's ⚖ arrow), it sets progressPane itself first.
  // Design v3 order: goals, the trend (what you open it for), add a weigh-in,
  // import, then the list.
  let html=progressTabsHtml()
    + '<div class="card"><div class="sec-title">'+ico("target")+esc(possessive(p))+' goals</div>'
    + (goal ? '<div style="white-space:pre-wrap">'+esc(goal)+'</div>'
            : '<div class="hint" style="margin:0">No goals set yet - add them via the gear menu.</div>')
    + '</div>';
  if(on) html+='<div class="card"><div class="sec-title">'+ico("trend")+'Bodyweight · '+esc(p)+'</div>'
    + '<div class="big-stat">'+(latest
        ? '<b class="num">'+latest.kg+'<small> kg</small></b><span>'+esc(relTime(latest.date))+'</span>'
        : '<span>No bodyweight logged for '+esc(p)+' yet - add one below, or import from your scale app.</span>')+'</div>'
    + (hist.length?'<div class="chart-box" style="height:220px"><canvas id="bwChart"></canvas></div>':'')
    + '</div>';
  if(on) html+='<div class="card"><div class="sec-title">Add a weigh-in</div>'
    + '<div class="bw-add">'
    + '<label class="fld">Date<input id="bwDate" type="date" value="'+localDateStr()+'"></label>'
    + '<label class="fld">kg<input id="bwKg" type="number" inputmode="decimal" step="0.1" placeholder="e.g. 76"></label>'
    + '<button class="btn btn-primary" id="bwAdd">Add</button>'
    + '</div>'
    + '<button class="mini" id="bwImport" style="margin-top:12px">'+ico("upload")+'Import from scale (CSV)</button>'
    + '<input id="bwFile" type="file" accept=".csv,text/csv,text/plain" style="display:none">'
    + '<div class="hint" style="margin-top:6px">A CSV exported from your scale app (e.g. 1byone Health). Date + weight columns are detected automatically.</div>'
    + '</div>';
  if(on) html+=measurementsCardHtml(p);
  if(on && hist.length){
    html+='<div class="card"><div class="sec-title">'+hist.length+' entr'+(hist.length===1?"y":"ies")+'</div><div id="bwList"></div></div>';
  }
  document.getElementById("view").innerHTML=html;
  wirePaneToggle();
  if(!on) return;
  wireMeasurements(p);

  document.getElementById("bwAdd").onclick=()=>{
    const kg=parseFloat(document.getElementById("bwKg").value);
    const date=document.getElementById("bwDate").value||localDateStr();
    if(isNaN(kg)){ toast("Enter a weight"); return; }
    addBodyweight(p, date, kg); save(); renderPeople(); renderBody(); toast("Saved");
  };
  document.getElementById("bwImport").onclick=()=>document.getElementById("bwFile").click();
  document.getElementById("bwFile").onchange=e=>{
    const f=e.target.files[0]; if(!f) return;
    const rd=new FileReader();
    rd.onload=()=>{ const res=importBodyweightCsv(rd.result, p); if(res.added){ save(); renderPeople(); } renderBody(); toast(res.msg); };
    rd.readAsText(f);
  };
  if(hist.length){
    const list=document.getElementById("bwList");
    list.innerHTML=hist.map(b=>'<div class="log-row bw-row">'
      + '<div><b class="num">'+b.kg+' kg</b> <span class="ex-meta num">'+esc(b.date)+' · '+relTime(b.date)+'</span></div>'
      + '<button class="mini" data-bwdel="'+esc(b.person)+'|'+esc(b.date)+'" style="color:var(--bad)">Delete</button></div>').join("");
    list.querySelectorAll("[data-bwdel]").forEach(btn=>btn.onclick=()=>{
      const a=btn.dataset.bwdel.split("|");
      tombstoneBodyweight(a[0], a[1]);
      save(); renderPeople(); renderBody(); toast("Deleted"); autoSync();
    });
    drawBwChart(p);
  }
}
function drawBwChart(person){
  const pts=bwFor(person).map(b=>({x:b.date, y:b.kg}));
  const i=state.people.indexOf(person);
  if(bwChart) bwChart.destroy();
  const dark=document.documentElement.getAttribute("data-theme")==="dark";
  const col=swatchColor(state.colors[i],dark);
  const {tickCol, gridCol}=chartColors(dark);
  bwChart=new Chart(document.getElementById("bwChart"),{
    type:"line", data:{datasets:[{label:person+" (kg)", data:pts, borderColor:col, backgroundColor:col, tension:.25, spanGaps:true}]},
    options:{responsive:true, maintainAspectRatio:false, parsing:false,
      scales:{x:{type:"category", labels:[...new Set(bwFor(person).map(b=>b.date))].sort(), ticks:{color:tickCol}, grid:{color:gridCol}},
        y:{beginAtZero:false, title:{display:true, text:"kg", color:tickCol}, ticks:{color:tickCol}, grid:{color:gridCol}}},
      plugins:{legend:{position:"top", labels:{color:tickCol}}}}
  });
}

// ---- Body measurements (tape, cm), in the Body pane ----------------------
// One row per person+date: {person, date, cm:{waist:82, ...}, updatedAt}. Taken every
// MEASURE_DAYS, so Home shows a due line once that has passed.
const MEASURES={neck:"Neck", shoulders:"Shoulders", chest:"Chest", waist:"Waist", hips:"Hips",
  armL:"Upper arm L", armR:"Upper arm R", forearmL:"Forearm L", forearmR:"Forearm R",
  thighL:"Thigh L", thighR:"Thigh R", calfL:"Calf L", calfR:"Calf R"};
const MEASURE_GROUPS=[["Waist",["waist"]],["Chest",["chest"]],["Hips",["hips"]],["Shoulders",["shoulders"]],["Neck",["neck"]],
  ["Upper arm",["armL","armR"]],["Forearm",["forearmL","forearmR"]],["Thigh",["thighL","thighR"]],["Calf",["calfL","calfR"]]];
const MEASURE_DAYS=28;
let measureChart=null, measureGroup=0;
function measuresFor(person){
  return (state.measurements||[]).filter(m=>m && m.person===person && m.date)
    .sort((a,b)=> a.date<b.date?-1: a.date>b.date?1:0);
}
function measurementsDue(person){
  const rows=measuresFor(person);
  return !rows.length || daysAgo(rows[rows.length-1].date)>=MEASURE_DAYS;
}
function measurementsCardHtml(person){
  const rows=measuresFor(person), last=rows[rows.length-1], prev=(last&&last.cm)||{};
  const when=last ? 'Last taken '+esc(relTime(last.date))+(measurementsDue(person)?', due again now.':', next due in '+(MEASURE_DAYS-daysAgo(last.date))+' days.') : 'None yet.';
  return '<div class="card"><div class="sec-title">'+ico("trend")+'Measurements · '+esc(person)+'</div>'
    + '<div class="hint" style="margin:0 0 10px">'+when+' Every 4 weeks: morning, before food, relaxed, tape level and snug.</div>'
    + (rows.length ? '<label class="fld">Measurement<select id="msGroup">'
        + MEASURE_GROUPS.map((g,i)=>'<option value="'+i+'"'+(i===measureGroup?' selected':'')+'>'+g[0]+'</option>').join("")+'</select></label>'
        + '<div class="chart-box" style="height:200px;margin-top:10px"><canvas id="msChart"></canvas></div>' : '')
    + '<details class="ms-add"'+(rows.length?'':' open')+'><summary class="mini">Add measurements</summary>'
    + '<label class="fld" style="margin-top:10px">Date<input id="msDate" type="date" value="'+localDateStr()+'"></label>'
    + '<div class="ms-grid">'+Object.keys(MEASURES).map(k=>'<label class="fld">'+MEASURES[k]+' (cm)<input data-ms="'+k+'" type="number" inputmode="decimal" step="0.1"'+(prev[k]!=null?' placeholder="'+prev[k]+'"':'')+'></label>').join("")+'</div>'
    + '<div class="hint" style="margin-top:6px">Leave out any you didn\'t take. Saving the same date again replaces it.</div>'
    + '<button class="btn btn-primary" id="msSave" style="margin-top:10px">Save</button></details></div>';
}
function wireMeasurements(person){
  const sel=document.getElementById("msGroup");
  if(sel){ sel.onchange=()=>{ measureGroup=+sel.value; drawMeasureChart(person); }; drawMeasureChart(person); }
  document.getElementById("msSave").onclick=()=>{
    const cm={};
    document.querySelectorAll("[data-ms]").forEach(i=>{ const v=parseFloat(i.value); if(v>0) cm[i.dataset.ms]=Math.round(v*10)/10; });
    if(!Object.keys(cm).length){ toast("Enter at least one measurement"); return; }
    const date=document.getElementById("msDate").value||localDateStr();
    const ex=state.measurements.find(m=>m.person===person && m.date===date);
    if(ex){ ex.cm=cm; ex.updatedAt=Date.now(); } else state.measurements.push({person, date, cm, updatedAt:Date.now()});
    save(); renderBody(); toast("Saved");
  };
}
function drawMeasureChart(person){
  const rows=measuresFor(person), keys=MEASURE_GROUPS[measureGroup][1];
  const dark=document.documentElement.getAttribute("data-theme")==="dark";
  const col=swatchColor(state.colors[state.people.indexOf(person)],dark);
  const {tickCol, gridCol}=chartColors(dark);
  const sets=keys.map((k,j)=>({label:MEASURES[k], data:rows.map(r=>(r.cm&&r.cm[k]!=null)?r.cm[k]:null),
    borderColor:j?tickCol:col, backgroundColor:j?tickCol:col, borderDash:j?[5,4]:[], tension:.25, spanGaps:true}));
  if(measureChart) measureChart.destroy();
  measureChart=new Chart(document.getElementById("msChart"),{
    type:"line", data:{labels:rows.map(r=>r.date), datasets:sets},
    options:{responsive:true, maintainAspectRatio:false,
      scales:{x:{ticks:{color:tickCol, maxTicksLimit:6}, grid:{color:gridCol}},
        y:{beginAtZero:false, title:{display:true, text:"cm", color:tickCol}, ticks:{color:tickCol}, grid:{color:gridCol}}},
      plugins:{legend:{display:keys.length>1, labels:{color:tickCol}}}}
  });
}

// ---- Food: the Progress pane for meals the Home Hub captures -------------
// View only. Meals are added and fixed in the hub (Training-Data/docs/home-hub-link.md); this
// side shows each day against the person's targets.
let foodChart=null, foodMetric="protein";
function foodTarget(person){ return (state.nutritionTargets||{})[person]||{}; }
function hasFoodData(person){
  if(!featOn(person, "food")) return false;
  const t=foodTarget(person);
  return !!(t.kcal || t.protein) || (state.meals||[]).some(m=>m && m.person===person);
}
// One person's meals grouped by date: {date: {kcal, protein, fibre, meals}}, meals in time
// order. Fibre stays null for a day with no fibre recorded: unknown, not 0.
function foodDays(person){
  const days={};
  (state.meals||[]).filter(m=>m && m.person===person && m.date).forEach(m=>{
    const d=days[m.date]||(days[m.date]={kcal:0, protein:0, fibre:null, meals:[]});
    d.kcal+=+m.kcal||0; d.protein+=+m.protein||0; d.meals.push(m);
    if(m.fibre!=null) d.fibre=(d.fibre||0)+(+m.fibre||0);
  });
  Object.keys(days).forEach(k=>days[k].meals.sort((a,b)=>String(a.loggedAt||"").localeCompare(String(b.loggedAt||""))));
  return days;
}
const dayLabel=d=>new Date(d+"T12:00").toLocaleDateString("en-GB",{weekday:"short", day:"numeric", month:"short"});
function mealRowsHtml(meals){
  return meals.map(m=>{
    const t=new Date(m.loggedAt), hm=isNaN(t)?"":String(t.getHours()).padStart(2,"0")+":"+String(t.getMinutes()).padStart(2,"0");
    return '<div class="log-row meal-row"><div>'+(hm?'<span class="ex-meta num">'+hm+'</span> ':'')+esc(m.description||"Meal")
      + (m.amount>0 && (m.unit==="g"||m.unit==="ml") ? ' <span class="ex-meta num">'+Math.round(m.amount)+' '+m.unit+'</span>' : '')
      + (m.estimated?' <span class="pill" title="The macros are an estimate, not a database lookup">est.</span>':'')+'</div>'
      + '<span class="ex-meta num">'+Math.round(+m.kcal||0)+' kcal · '+Math.round(+m.protein||0)+' g</span></div>';
  }).join("");
}
function foodBarHtml(label, have, target, unit){
  const pct=target ? Math.min(100, Math.round(have/target*100)) : 0;
  return '<div class="cov-row"><span class="cov-name">'+label+'</span>'
    + '<span class="cov-bar v3">'+(target?'<i style="width:100%"></i>':'')+(pct?'<b style="width:'+pct+'%"></b>':'')+'</span>'
    + '<span class="cov-n" style="flex-basis:104px">'+Math.round(have).toLocaleString()+(target?' / '+target.toLocaleString():'')+unit+'</span></div>';
}
const fibreText=d=>d.fibre==null?'–':Math.round(d.fibre)+' g';
const dayTotalsText=d=>Math.round(d.kcal).toLocaleString()+' kcal · '+Math.round(d.protein)+' g · fibre '+fibreText(d);
function renderFood(){
  const p=state.people[state.activePerson];
  const t=foodTarget(p), days=foodDays(p), today=localDateStr();
  const td=days[today]||{kcal:0, protein:0, fibre:null, meals:[]};
  let html=progressTabsHtml()
    + '<div class="card"><div class="sec-title">'+ico("target")+'Today · '+esc(p)+'</div>'
    + foodBarHtml("Calories", td.kcal, t.kcal, "")
    + foodBarHtml("Protein", td.protein, t.protein, " g")
    + '<div class="cov-row"><span class="cov-name">Fibre</span><span class="cov-bar v3"></span><span class="cov-n" style="flex-basis:104px">'+fibreText(td)+'</span></div>'
    + (td.meals.length ? '<div style="margin-top:10px">'+mealRowsHtml(td.meals)+'</div>'
        : '<div class="hint" style="margin:10px 0 0">Nothing logged today. Meals are added in the Home Hub.</div>')
    + (t.kcal||t.protein ? '' : '<div class="hint" style="margin:6px 0 0">Set daily targets in the gear menu.</div>')
    + '</div>';
  html+='<div class="card"><div class="flex-between"><div class="sec-title" style="margin:0">'+ico("trend")+'Last 14 days</div>'
    + '<div class="ptoggle">'+[["protein","Protein"],["kcal","Calories"]].map(o=>'<button type="button" data-fm="'+o[0]+'"'+(foodMetric===o[0]?' class="active"':'')+'>'+o[1]+'</button>').join("")+'</div></div>'
    + '<div class="chart-box" style="height:200px;margin-top:10px"><canvas id="foodChart"></canvas></div></div>';
  const past=[shiftDate(today,-1), shiftDate(today,-2)].filter(d=>days[d]);
  if(past.length){
    html+='<div class="card"><div class="sec-title">Last two days</div>'
      + past.map(d=>'<details class="food-day"><summary class="flex-between"><span>'+esc(dayLabel(d))+'</span><span class="ex-meta num">'+dayTotalsText(days[d])+'</span></summary>'
          + mealRowsHtml(days[d].meals)+'</details>').join("")
      + '</div>';
  }
  document.getElementById("view").innerHTML=html;
  wirePaneToggle();
  document.querySelectorAll("[data-fm]").forEach(b=>b.onclick=()=>{ foodMetric=b.dataset.fm; renderFood(); });
  drawFoodChart(p, days, today, t);
}
function drawFoodChart(person, days, today, target){
  const dates=[]; for(let i=13;i>=0;i--) dates.push(shiftDate(today,-i));
  const goal=target[foodMetric];
  const dark=document.documentElement.getAttribute("data-theme")==="dark";
  const col=swatchColor(state.colors[state.people.indexOf(person)],dark);
  const {tickCol, gridCol}=chartColors(dark);
  const sets=[{type:"bar", label:foodMetric==="kcal"?"Calories":"Protein (g)", data:dates.map(d=>days[d]?Math.round(days[d][foodMetric]):0), backgroundColor:col, borderRadius:4}];
  if(goal) sets.push({type:"line", label:"Target", data:dates.map(()=>goal), borderColor:tickCol, borderDash:[5,4], pointRadius:0, borderWidth:1.5});
  if(foodChart) foodChart.destroy();
  foodChart=new Chart(document.getElementById("foodChart"),{
    type:"bar", data:{labels:dates.map(d=>new Date(d+"T12:00").toLocaleDateString("en-GB",{day:"numeric", month:"short"})), datasets:sets},
    options:{responsive:true, maintainAspectRatio:false,
      scales:{x:{ticks:{color:tickCol, maxTicksLimit:7, maxRotation:0}, grid:{display:false}}, y:{beginAtZero:true, ticks:{color:tickCol}, grid:{color:gridCol}}},
      plugins:{legend:{display:false}}}
  });
}

// ---- Program tab: a week table, a page per day and a page per session ---------------------
// Where each person is in the tab is kept per person (pgUi), because both of them use it from
// one phone and swap between sets: switching person re-renders from that person's own place.
const pgUi={};
function pgU(){
  const me=state.people[state.activePerson];
  return pgUi[me]||(pgUi[me]={route:"week", key:"", day:"", from:"week"});
}
const pgShort=d=>d.slice(0,3);
const pgToday=()=>DAY_NAMES[(new Date(localDateStr()+"T12:00:00").getDay()+6)%7];
const pgPlural=(n,w)=>n+" "+w+(n===1?"":"s");
const pgOnDay=(prog,d)=>orderedKeys(prog).filter(k=>daysOf(prog.sessions[k]).indexOf(d)>=0);
// Changes waiting on one session: the coach's on your own program, and edits others sent to it.
function pgWaiting(t, k){
  if(!t.direct) return 0;
  const coach=t.live===progOf(t.me) ? changesForSession(t.prog.sessions[k].name).length : 0;
  return coach+editsForMe().filter(c=>c.kind==="person" && c.programId===t.live.id && c.proposed.sessions && k in c.proposed.sessions).length;
}
// .notes textareas are `overflow:hidden`, so anything past the visible rows was
// invisible while typing it. Grow to fit instead. No-ops while hidden
// (scrollHeight is 0) - call it again when the textarea is revealed.
function autoGrow(ta){
  if(!ta || !ta.scrollHeight) return;
  ta.style.height="auto";
  // scrollHeight is content+padding; under border-box the borders need adding
  // back or the last line sits a couple of pixels under the edge.
  ta.style.height=(ta.scrollHeight + (ta.offsetHeight-ta.clientHeight))+"px";
}
// ---- bottom sheets ----------------------------------------------------------------------------
// One dialog holds every Program sheet: PGS[kind](sh) returns its html, PGC[kind] its class. Its
// buttons carry data-pga (click), data-pgi (input) and data-pgc (change), routed to PGA / PGI / PGH.
const PGS={}, PGC={}, PGA={}, PGI={}, PGH={};
const pgSheetEl=document.getElementById("pgSheet");
let pgSh=null;
function pgHead(title, extra){
  return '<div class="pgsheet-h"><h3>'+esc(title)+'</h3>'+(extra||"")+'<button class="pgb ic txt" data-pga="close" aria-label="Close">'+ico("x")+'</button></div>';
}
function pgPaint(first){
  const b=pgSheetEl.querySelector(".pgsheet-b"), top=b?b.scrollTop:0;
  pgSheetEl.className="pgsheet "+(PGC[pgSh.kind]||"");
  pgSheetEl.innerHTML=PGS[pgSh.kind](pgSh);
  const nb=pgSheetEl.querySelector(".pgsheet-b"); if(nb && !first) nb.scrollTop=top;
}
function pgOpen(kind, data){
  pgSh=Object.assign({kind:kind}, data||{});
  pgPaint(true);
  if(!pgSheetEl.open) pgSheetEl.showModal();
}
function pgClose(){ if(pgSheetEl.open) pgSheetEl.close(); }
pgSheetEl.addEventListener("close", ()=>{ pgSh=null; pgSheetEl.innerHTML=""; });
pgSheetEl.addEventListener("click", e=>{
  if(e.target===pgSheetEl){ pgClose(); return; }
  const b=e.target.closest("[data-pga]");
  if(b && !b.disabled && PGA[b.dataset.pga]) PGA[b.dataset.pga](b, e);
});
pgSheetEl.addEventListener("input", e=>{ const b=e.target.closest("[data-pgi]"); if(b && PGI[b.dataset.pgi]) PGI[b.dataset.pgi](b, e); });
pgSheetEl.addEventListener("change", e=>{ const b=e.target.closest("[data-pgc]"); if(b && PGH[b.dataset.pgc]) PGH[b.dataset.pgc](b, e); });
PGA.close=pgClose;
// The page's own buttons, routed the same way.
document.getElementById("view").addEventListener("click", e=>{
  const b=e.target.closest("[data-pga]");
  if(b && !b.disabled && PGA[b.dataset.pga]) PGA[b.dataset.pga](b, e);
});
function pgGo(route, o){
  Object.assign(pgU(), {route:route}, o||{});
  renderEdit(); window.scrollTo(0, 0);
}

// ---- pages ------------------------------------------------------------------------------------
function pgNotMine(t){
  const who=t.live.members.join(" and ");
  return t.direct ? "" : '<div class="pgnot">Not your program. Edits are sent to '+esc(who)+' to accept. Nothing changes until '+(t.live.members.length>1 ? "they do" : esc(who)+" does")+'.</div>';
}
function pgProgramIds(t){
  return Object.keys(state.programs).filter(id=>state.programs[id].members.length || id===t.live.id);
}
function pgTopHtml(t){
  return '<div class="pgprow">'+(pgProgramIds(t).length>1
    ? '<button class="pgb pgpick" data-pga="picker"><span class="pgell">'+esc(programLabel(t.live))+'</span>'+ico("down")+'</button>'
    : '<div class="pgpick pgsolo pgell">'+esc(programLabel(t.live))+'</div>')
    + (pgChangeItems().length ? '<button class="pgb on" data-pga="chg" aria-label="'+pgPlural(pgChangeItems().length,"change")+' waiting">'+ico("chat")+pgChangeItems().length+'</button>' : '')+'</div>';
}
function pgStripHtml(t, sel){
  const today=pgToday();
  return '<div class="pgstrip">'+DAY_NAMES.map(d=>{
    const L=pgOnDay(t.prog, d);
    return '<button class="pgds'+(L.length?'':' rest')+(d===today?' today':'')+(d===sel?' on':'')+'" data-pga="day" data-d="'+d+'" aria-label="'+d+(L.length?', '+pgPlural(L.length,"session"):', rest day')+'"><span>'+pgShort(d)+'</span><span class="dots">'
      + L.map(k=>'<b'+(pgWaiting(t,k)?' class="w"':'')+'></b>').join("")+'</span></button>';
  }).join("")+'</div>';
}
// The badges a session carries: auto-picked on this day, its other days, whose it is, changes waiting.
function pgTags(t, k, d, L){
  const s=t.prog.sessions[k], other=daysOf(s).filter(x=>x!==d), w=pgWaiting(t, k);
  return (d && L.length>1 && (s.autoPick||{})[d] ? '<span class="pgtag" aria-label="Auto-picked">'+ico("starf")+'</span>' : '')
    + (other.length ? '<span class="pgtag mute">+'+other.map(pgShort).join(",")+'</span>' : '')
    + (s.person && s.name.indexOf(s.person)<0 ? '<span class="pgtag mute">'+esc(s.person)+'</span>' : '')
    + (w ? '<span class="pgtag" aria-label="'+pgPlural(w,"change")+' waiting">'+ico("chat")+w+'</span>' : '');
}
function pgSessBtn(t, k, d, L){
  const s=t.prog.sessions[k];
  return '<button class="pgsb" data-pga="open" data-k="'+esc(k)+'" data-d="'+d+'"><span class="pgell">'+esc(s.name)+'</span>'+pgTags(t, k, d, L)
    + '<span class="pgsub">'+s.exercises.length+'</span></button>';
}
function pgStagedHtml(t){
  if(t.direct) return "";
  const n=Object.keys(diffPrograms(t.work.base, t.prog).proposed.sessions).length;
  if(!n) return "";
  const moved=t.work.baseVersion!==t.live.version && t.work.ack!==t.live.version;
  return '<div class="pgstaged"><span class="pgsub">'+pgPlural(n,"session")+' changed</span><div class="pgbtnrow"><button class="pgb" data-pga="discard">Discard</button>'
    + '<button class="pgb pri" data-pga="send"'+(moved?' disabled':'')+'>'+ico("send")+'Send to '+esc(t.live.members.join(" and "))+'</button></div></div>';
}
const pgStickyHtml=t=>{ const h=pgStagedHtml(t); return h ? '<div class="pgsticky">'+h+'</div>' : ""; };
function pgEndButtons(){
  return '<div class="pgbtn2"><button class="pgb" data-pga="addsess">'+ico("plus")+'Add session</button>'
    + '<button class="pgb" data-pga="importsess">'+ico("upload")+'Import shared</button></div>';
}
function pgWeekHtml(t){
  const prog=t.prog, today=pgToday(), keys=orderedKeys(prog), opt=keys.filter(k=>!daysOf(prog.sessions[k]).length);
  let html=pgTopHtml(t)+pgNotMine(t);
  if(!keys.length) return html+'<div class="card empty">No sessions yet.<br>Tap <b>Add session</b> below to create your first workout day.</div>'+pgEndButtons()+pgStickyHtml(t);
  html+=pgStripHtml(t, "")+'<div class="card pgwk">'+DAY_NAMES.map(d=>{
    const L=pgOnDay(prog, d);
    return '<div class="pgwrow"><button class="pgdl'+(d===today?' today':'')+'" data-pga="day" data-d="'+d+'" aria-label="'+d+', all sessions">'+pgShort(d)+'</button><div>'
      + (L.length ? L.map(k=>pgSessBtn(t, k, d, L)).join("") : '<div class="pgrest">Rest</div>')+'</div></div>';
  }).join("")
    + (opt.length ? '<div class="pgopt">Optional</div><div class="pgwrow nolead"><div class="pgdl"></div><div>'+opt.map(k=>pgSessBtn(t, k, "", [])).join("")+'</div></div>' : '')
    + '</div>';
  return html+pgEndButtons()+pgStickyHtml(t);
}
function pgDayHtml(t, u){
  const prog=t.prog, d=u.day, L=pgOnDay(prog, d);
  return '<div class="pghead"><button class="pgback" data-pga="week">'+ico("back")+'Week</button></div><h2 class="pgh">'+d+'</h2>'
    + '<div class="pgsub" style="margin:4px 0 12px">'+(L.length ? pgPlural(L.length,"session") : "Rest day")+'</div>'+pgNotMine(t)
    + L.map(k=>{
      const s=prog.sessions[k], names=s.exercises.slice(0,3).map(x=>x.name);
      return '<button class="pgsc" data-pga="open" data-from="day" data-k="'+esc(k)+'" data-d="'+d+'"><span class="pgxn"><b class="pgell" style="display:block">'+esc(s.name)+'</b>'
        + '<span class="t" style="display:block">'+pgPlural(s.exercises.length,"exercise")+(names.length?': '+esc(names.join(", ")):'')+'</span></span>'+pgTags(t, k, d, L)+'<span class="pggo">'+ico("chevron")+'</span></button>';
    }).join("")+pgStickyHtml(t);
}
// One exercise row: name, mono target, warm-up line, and a tap opens its editor.
// ---- page and picker actions ------------------------------------------------------------------
PGA.day=b=>pgGo("day", {day:b.dataset.d, key:""});
PGA.open=b=>pgGo("session", {key:b.dataset.k, day:b.dataset.d||"", from:b.dataset.from||"week"});
PGA.week=()=>pgGo("week", {key:"", day:""});
PGA.back=()=>{ const u=pgU(); if(u.from==="day" && u.day) pgGo("day", {key:""}); else PGA.week(); };
PGA.discard=()=>{ const t=editTarget(); if(t.direct) return; delete editWork[t.key]; renderEdit(); toast("Discarded"); };
PGA.send=sendProgramEdit;
PGA.importsess=()=>importSessionDlg.showModal();
PGA.picker=()=>pgOpen("picker", {val:editTarget().live.id});
PGH.pickr=b=>{ pgSh.val=b.value; };
PGA.pickgo=()=>{
  const me=state.people[state.activePerson];
  editSel[me]=pgSh.val; delete pgUi[me];
  pgClose(); renderEdit(); window.scrollTo(0, 0);
};
PGS.picker=sh=>{
  const t=editTarget();
  return pgHead("Program")+'<div class="pgsheet-b">'+pgProgramIds(t).map(id=>{
    const p=state.programs[id], mine=p.members.indexOf(t.me)>=0, n=Object.keys(p.sessions).length;
    return '<label class="pgradio"><input type="radio" name="pgp" value="'+esc(id)+'"'+(id===sh.val?' checked':'')+' data-pgc="pickr"><span class="t">'+esc(programLabel(p))
      + '<small>'+(mine ? 'Yours, '+pgPlural(n,"session")+', edits save straight away' : 'Not yours, your edits are sent to '+esc(p.members.join(" and "))+' to accept')+'</small></span></label>';
  }).join("")+'</div><div class="pgsheet-f"><button class="pgb pri" data-pga="pickgo">Open</button></div>';
};

// One exercise row: a drag handle, then name, mono target and warm-up line; a tap opens its editor.
function pgExRowHtml(k, ei, ex){
  const chips=changesForSession((editProg().sessions[k]||{}).name).filter(c=>c.exercise===ex.name && c.op!=="add").map(pgChipHtml).join("");
  return '<div class="pgxw" data-i="'+ei+'"><div class="pgcr">'
    + '<button type="button" class="pggrip" aria-label="Reorder '+esc(ex.name)+'. Drag, or use the up and down arrow keys.">'+ico("grip")+'</button>'
    + '<button class="pgm" data-pga="ex" data-i="'+ei+'"><span class="pgxn"><b>'+esc(ex.name||"Unnamed exercise")+'</b><span class="t">'+esc(ex.target)+'</span>'
    + (ex.warmup?'<span class="w">Warm-up: '+esc(ex.warmup)+'</span>':'')+(msGet(state.people[state.activePerson], ex.name)?'<span class="w">Settings saved</span>':'')+'</span><span class="pggo">'+ico("chevron")+'</span></button></div>'+chips+'</div>';
}
// A coach change shown where it lands: under its exercise, in the exercise sheet, and at the foot of the list for an add.
function pgChipHtml(c){
  return '<button class="pginl'+(c.op==="remove"?' dng':'')+'" data-pga="chg"><span class="lbl">Coach suggests</span><b>'+esc(describeChange(c))+'</b></button>';
}
function pgNoteRow(label, text){
  return text ? '<button class="pgnrow" data-pga="notes" aria-label="Edit '+label.toLowerCase()+' notes"><span class="pgxn"><b>'+label+'</b><span class="t">'+esc(text.split("\n").filter(Boolean).join(", "))+'</span></span><span class="pggo">'+ico("chevron")+'</span></button>' : "";
}
// The weekday chips, and for each chosen day whether this session is that day's auto-pick.
function pgDaysBoxHtml(t, k){
  const s=t.prog.sessions[k], mine=daysOf(s);
  return '<div class="pglab">Days</div><div class="pgchips">'+DAY_NAMES.map(d=>'<button data-pga="dayt" data-d="'+d+'" class="'+(mine.indexOf(d)>=0?'on':'')+'" aria-pressed="'+(mine.indexOf(d)>=0)+'" aria-label="'+d+'">'+pgShort(d)+'</button>').join("")+'</div>'
    + (mine.length ? mine.map(d=>{
      const others=pgOnDay(t.prog, d).filter(x=>x!==k), on=!others.length || !!(s.autoPick||{})[d];
      return '<div class="pgsw" style="margin-top:6px"><span class="t">Auto-pick on '+d+'<small>'+(others.length ? esc(others.map(x=>t.prog.sessions[x].name).join(", "))+(others.length>1?' are':' is')+' also on '+d : 'Only session on '+d+', so it is picked')+'</small></span>'
        + '<button class="pgknob'+(on?' on':'')+'" data-pga="auto" data-d="'+d+'"'+(others.length?'':' disabled')+' aria-pressed="'+on+'" aria-label="Auto-pick '+esc(s.name)+' on '+d+'"></button></div>';
    }).join("") : '<div class="hint" style="margin-top:8px">No day set, so it sits under Optional.</div>');
}
function pgSessionHtml(t, u){
  const k=u.key, s=t.prog.sessions[k], n=s.exercises.length, waiting=pgWaiting(t, k);
  const adds=t.direct && t.live===progOf(t.me) ? changesForSession(s.name).filter(c=>c.op==="add") : [];
  const autoOn=daysOf(s).filter(d=>pgOnDay(t.prog, d).length>1 && (s.autoPick||{})[d]);
  const list=exerciseBlocks(s.exercises).map(block=>{
    const rows=block.eis.map(ei=>pgExRowHtml(k, ei, s.exercises[ei])).join("");
    return block.type==="group" ? '<div class="pgss"><div class="pgss-l">'+ico("swap")+'Superset</div>'+rows+'</div>' : rows;
  }).join("");
  return '<div class="pghead"><button class="pgback" data-pga="back">'+ico("back")+(u.from==="day" && u.day ? u.day : "Week")+'</button><span style="flex:1"></span>'
    + '<button class="pgb ic" data-pga="more" aria-label="Session menu: rename, share, delete">'+ico("more")+'</button></div>'
    + '<h2 class="pgh">'+esc(s.name)+'</h2><div class="pgsub" style="margin:4px 0 12px">'+esc(dayText(s))+', '+pgPlural(n,"exercise")+(s.person?', '+esc(s.person)+' only':'')+'</div>'+pgNotMine(t)
    + (waiting ? '<button class="pgwait" data-pga="chg">'+ico("chat")+'<span><b>'+pgPlural(waiting,"change")+' waiting</b><small>Review and apply</small></span></button>' : '')
    + '<div class="card pgdcard"><button class="pgdrow'+(u.daysOpen?' open':'')+'" data-pga="daystoggle" aria-expanded="'+!!u.daysOpen+'">'+ico("calendar")
    + '<span class="pgdt">Days<small>'+esc(dayText(s))+(autoOn.length?', auto-picked on '+autoOn.map(pgShort).join(", "):'')+'</small></span><span class="chv">'+ico("chevron")+'</span></button>'
    + (u.daysOpen ? '<div class="pgdbody">'+pgDaysBoxHtml(t, k)+'</div>' : '')
    + '<button class="pgdrow sep" data-pga="who">'+ico("user")+'<span class="pgdt">For<small>'+esc(pgWhoText(t, s.person))+'</small></span><span class="chv">'+ico("chevron")+'</span></button></div>'
    + '<div class="card pgx" id="pgxl">'+pgNoteRow("Warm-up", s.warmupNote||"")+list+(n?"":'<div class="pgempty">No exercises yet.</div>')+pgNoteRow("Cool-down", s.cooldownNote||"")+'</div>'+adds.map(c=>pgChipHtml(c).replace('class="pginl"','class="pginl add"')).join("")
    + '<div class="pgsticky">'+pgStagedHtml(t)+'<div class="pgbar"><button class="pgb" data-pga="exnew" aria-label="Add exercise">'+ico("plus")+'Exercise</button>'
    + '<button class="pgb" data-pga="notes">'+ico("note")+'Notes</button>'+(copyTargets(t.live).length ? '<button class="pgb" data-pga="copy">'+ico("copy")+'Copy</button>' : '')+'</div></div>';
}

// ---- session actions and sheets ---------------------------------------------------------------
const pgKey=()=>pgU().key;
PGA.ex=b=>openExDlg(pgKey(), +b.dataset.i);
PGA.exnew=()=>openExDlg(pgKey(), null);
PGA.daystoggle=()=>{ const u=pgU(); u.daysOpen=!u.daysOpen; renderEdit(); };
PGA.dayt=b=>{
  const s=editProg().sessions[pgKey()], d=b.dataset.d, u=pgU(), days=daysOf(s);
  setSessionDays(s, days.indexOf(d)>=0 ? days.filter(x=>x!==d) : days.concat(d));
  if(u.day===d && s.days.indexOf(d)<0) u.day=s.days[0]||"";
  saveEdit(); renderEdit();
};
PGA.auto=b=>{
  const prog=editProg(), k=pgKey(), s=prog.sessions[k], d=b.dataset.d, was=!!(s.autoPick||{})[d];
  pgOnDay(prog, d).forEach(x=>{ const o=prog.sessions[x]; if(o.autoPick){ delete o.autoPick[d]; if(!Object.keys(o.autoPick).length) delete o.autoPick; } });
  if(!was) s.autoPick=Object.assign(s.autoPick||{}, {[d]:true});
  saveEdit(); renderEdit();
};
PGA.addsess=()=>{
  const prog=editProg();
  let key="new-session", n=2;
  while(prog.sessions[key]) key="new-session-"+(n++);
  prog.sessions[key]={name:"New session", exercises:[]};
  setSessionDays(prog.sessions[key], []);
  prog.order.push(key);
  saveEdit();
  pgGo("session", {key:key, day:"", from:"week", daysOpen:true});
  pgOpen("more", {key:key, name:"New session", arm:false});
};
// Notes: the five session note fields and the cardio switch, kept as a draft and written when Done is tapped.
const PG_NOTE_FIELDS=[
  ["warmupNote","Warm-up / mobility","e.g. 3 min cross-trainer, then shoulder mobility"],
  ["cooldownNote","Cool-down","e.g. 5 min easy bike, hamstring + hip flexor stretches"],
  ["garminNote","Watch workout","e.g. Connect > Workouts > Create a Workout > Run: warm up 10:00, repeat 4x (run 4:00 HR 165-173 / recover 2:00), cool down 5:00"],
  ["setupNote","Treadmill program / machine steps","e.g. 1: 5:00 at 8.0 warm-up jog / 2: 6:00 at 11.0 rep 1 / 3: 1:30 at 7.5 float / Step: Seated row = 2.5"],
  ["recordingNote","Recording (Garmin)","e.g. start on the warm-up jog, lap at the start and end of the 2km, end before the core work"]];
PGA.notes=()=>{
  const k=pgKey(), s=editProg().sessions[k], draft={cardio:!!s.cardio};
  PG_NOTE_FIELDS.forEach(f=>{ draft[f[0]]=s[f[0]]||""; });
  pgOpen("notes", {key:k, draft:draft});
};
PGI.note=b=>{ pgSh.draft[b.dataset.f]=b.value; };
PGA.cardio=b=>{ pgSh.draft.cardio=!pgSh.draft.cardio; setKnob(b, pgSh.draft.cardio); };
PGA.notesdone=()=>{
  const s=editProg().sessions[pgSh.key], d=pgSh.draft;
  PG_NOTE_FIELDS.forEach(f=>{ const v=d[f[0]].trim(); if(v) s[f[0]]=v; else delete s[f[0]]; });
  if(d.cardio) s.cardio=true; else delete s.cardio;
  saveEdit(); pgClose(); renderEdit();
};
PGC.notes="pgtall";
PGS.notes=sh=>{
  const cardio=sh.draft.cardio, area=(f,rows,gap)=>'<label class="fld" style="margin:'+gap+'">'+f[1]+'<textarea rows="'+rows+'" data-pgi="note" data-f="'+f[0]+'" placeholder="'+esc(f[2])+'">'+esc(sh.draft[f[0]])+'</textarea></label>';
  return pgHead(editProg().sessions[sh.key].name+" notes")+'<div class="pgsheet-b">'
    + PG_NOTE_FIELDS.slice(0,2).map(f=>area(f,4,"0 0 10px")).join("")
    + '<div class="pgsw"><span class="t">Cardio session<small>The watch records it, so Garmin fills in heart rate, zones and splits after it syncs.</small></span><button class="pgknob'+(cardio?' on':'')+'" data-pga="cardio" aria-pressed="'+cardio+'" aria-label="Cardio session"></button></div>'
    + PG_NOTE_FIELDS.slice(2).map(f=>area(f,3,"10px 0")).join("")
    + '</div><div class="pgsheet-f"><button class="pgb pri" data-pga="notesdone">Done</button></div>';
};
// Who a session is for: everyone on the program, or one person, who is then the only one offered it to log.
const pgWhoText=(t, p)=>p ? p+" only" : t.live.members.length>2 ? "Everyone" : "Both";
PGA.who=()=>{ const k=pgKey(); pgOpen("who", {key:k, val:editProg().sessions[k].person||""}); };
PGH.whor=b=>{ pgSh.val=b.value; };
PGA.whogo=()=>{
  const s=editProg().sessions[pgSh.key];
  if(pgSh.val!==(s.person||"")){ if(pgSh.val) s.person=pgSh.val; else delete s.person; saveEdit(); }
  pgClose(); renderEdit();
};
PGS.who=sh=>{
  const t=editTarget(), cur=t.prog.sessions[sh.key].person, opts=[""].concat(t.live.members, cur && t.live.members.indexOf(cur)<0 ? [cur] : []);
  return pgHead(t.prog.sessions[sh.key].name+" is for")+'<div class="pgsheet-b">'+opts.map(n=>
    '<label class="pgradio"><input type="radio" name="pgwho" value="'+esc(n)+'"'+(n===sh.val?' checked':'')+' data-pgc="whor"><span class="t">'+esc(n ? n+" only" : pgWhoText(t, ""))
    + '<small>'+(n ? 'Only '+esc(n)+' is offered it on the Log tab' : 'Anyone on this program can log it')+'</small></span></label>').join("")
    + '</div><div class="pgsheet-f"><button class="pgb pri" data-pga="whogo">Done</button></div>';
};
// The session menu: rename, share, delete.
PGA.more=()=>{ const k=pgKey(); pgOpen("more", {key:k, name:editProg().sessions[k].name, arm:false}); };
PGI.mname=b=>{ pgSh.name=b.value; };
PGA.share=()=>shareSession(pgSh.key);
PGA.moredone=()=>{
  const n=pgSh.name.trim(), s=editProg().sessions[pgSh.key];
  if(n && n!==s.name){ s.name=n; saveEdit(); }
  pgClose(); renderEdit();
};
PGA.delsess=()=>{
  if(!pgSh.arm){ pgSh.arm=true; pgPaint(); return; }
  const prog=editProg(), k=pgSh.key, name=prog.sessions[k].name;
  delete prog.sessions[k];
  prog.order=prog.order.filter(x=>x!==k);
  saveEdit(); pgClose(); pgGo("week", {key:"", day:""}); toast("Deleted "+name);
};
PGS.more=sh=>{
  const s=editProg().sessions[sh.key];
  return pgHead("Session")+'<div class="pgsheet-b"><label class="fld" style="margin-bottom:8px">Session name<input data-pgi="mname" value="'+esc(sh.name)+'"></label>'
    + '<button class="pglrow" data-pga="share">'+ico("upload")+'<span class="pgell" style="flex:1">Share session</span></button>'
    + '<button class="pglrow dng" data-pga="delsess">'+ico("trash")+'<span class="pgell" style="flex:1">'+(sh.arm ? 'Tap again to delete '+esc(s.name) : 'Delete '+esc(s.name))+'</span></button></div>'
    + '<div class="pgsheet-f"><button class="pgb pri" data-pga="moredone">Done</button></div>';
};
// Copy to another person: it waits in their changes until they accept.
PGA.copy=()=>{ const ts=copyTargets(editTarget().live); pgOpen("copy", {key:pgKey(), ts:ts, val:ts[0]}); };
PGH.copyr=b=>{ pgSh.val=b.value; };
PGA.copygo=()=>{ const k=pgSh.key, who=pgSh.val; pgClose(); sendSessionCopy(k, who); };
PGS.copy=sh=>pgHead("Copy "+editProg().sessions[sh.key].name+" to")+'<div class="pgsheet-b">'+sh.ts.map(n=>
  '<label class="pgradio"><input type="radio" name="pgcp" value="'+esc(n)+'"'+(n===sh.val?' checked':'')+' data-pgc="copyr"><span class="t">'+esc(n)
  + '<small>Waits in '+esc(possessive(n))+' changes until they accept. This session stays as it is.</small></span></label>').join("")
  + '</div><div class="pgsheet-f"><button class="pgb" data-pga="close">Cancel</button><button class="pgb pri" data-pga="copygo">'+ico("send")+'Send</button></div>';

// ---- reordering: drag the handle, or use the arrow keys on it ---------------------------------
// Moves the exercise at flat index `from` to the place of the one at `to`, a superset moving as one block.
function moveExercise(sessionKey, from, to){
  const arr=editProg().sessions[sessionKey].exercises, blocks=exerciseBlocks(arr), held=arr[from];
  const at=i=>blocks.findIndex(b=>b.eis.indexOf(i)>=0);
  const dir=at(to)>at(from) ? 1 : -1;
  for(let n=Math.abs(at(to)-at(from)); n>0; n--) moveBlock(sessionKey, arr.indexOf(held), dir);
  saveEdit(); renderEdit();
}
document.addEventListener("pointerdown", e=>{
  const g=e.target.closest(".pggrip");
  if(!g || (e.pointerType==="mouse" && e.button!==0)) return;
  const xl=document.getElementById("pgxl"), xw=g.closest(".pgxw"), xs=[].slice.call(xl.querySelectorAll(".pgxw")), from=xs.indexOf(xw), key=pgKey();
  const boxTop=()=>xl.getBoundingClientRect().top+window.scrollY;
  const tops=xs.map(x=>x.getBoundingClientRect().top+window.scrollY), hts=xs.map(x=>x.offsetHeight), y0=e.clientY, sc0=window.scrollY;
  let y=y0, to=from, raf=0, done=false;
  const drop=document.createElement("div"); drop.className="pgdrop"; drop.hidden=true; xl.appendChild(drop);
  xw.classList.add("lift");
  try{ g.setPointerCapture(e.pointerId); }catch(_){}
  e.preventDefault();
  function calc(){
    const dy=y-y0+(window.scrollY-sc0);
    xw.style.transform="translateY("+dy+"px)";
    const cy=tops[from]+hts[from]/2+dy;
    to=0; xs.forEach((x,j)=>{ if(j!==from && tops[j]+hts[j]/2<cy) to++; });
    drop.hidden=to===from;
    if(to!==from) drop.style.top=((to>from ? tops[to]+hts[to] : tops[to])-boxTop()-1)+"px";
  }
  function tick(){
    if(y<130) window.scrollBy(0,-10); else if(y>window.innerHeight-170) window.scrollBy(0,10);
    calc(); raf=requestAnimationFrame(tick);
  }
  function end(commit){
    if(done) return; done=true; cancelAnimationFrame(raf);
    g.removeEventListener("pointermove",mv); g.removeEventListener("pointerup",up); g.removeEventListener("pointercancel",cancel);
    xw.classList.remove("lift"); xw.style.transform=""; drop.remove();
    if(commit && to!==from) moveExercise(key, from, to);
  }
  const mv=ev=>{ y=ev.clientY; calc(); }, up=()=>end(true), cancel=()=>end(false);
  g.addEventListener("pointermove",mv); g.addEventListener("pointerup",up); g.addEventListener("pointercancel",cancel);
  calc(); raf=requestAnimationFrame(tick);
});
document.addEventListener("keydown", e=>{
  const g=e.target.closest && e.target.closest(".pggrip");
  if(!g || (e.key!=="ArrowUp" && e.key!=="ArrowDown")) return;
  e.preventDefault();
  const key=pgKey(), arr=editProg().sessions[key].exercises, held=arr[+g.closest(".pgxw").dataset.i];
  move(key+":"+arr.indexOf(held), e.key==="ArrowUp" ? -1 : 1);
  const ng=document.querySelector('.pgxw[data-i="'+arr.indexOf(held)+'"] .pggrip'); if(ng) ng.focus();
});

// ---- changes waiting: the coach's program changes and other people's edits, in one list --------
// Each is ticked, then applied (coach: Approve, person: Accept) or declined together.
function pgChangeItems(){
  return pendingChanges().filter(c=>!c.kind).map(c=>({id:String(c.id), coach:true, c:c}))
    .concat(editsForMe().map(c=>({id:String(c.id), coach:false, c:c})));
}
const pgTicks=()=>{ const u=pgU(); return u.ticks||(u.ticks={}); };
PGA.chg=()=>{ if(exDlg.open) exDlg.close(); pgOpen("chg"); };
PGH.tick=b=>{ pgTicks()[b.dataset.id]=b.checked; pgPaint(); };
PGA.tickall=()=>{
  const L=pgChangeItems(), ticks=pgTicks(), all=L.every(x=>ticks[x.id]);
  L.forEach(x=>{ ticks[x.id]=!all; });
  pgPaint();
};
function pgResolve(apply){
  const ticks=pgTicks(), ticked=pgChangeItems().filter(x=>ticks[x.id]);
  let done=0;
  ticked.forEach(x=>{
    (x.coach ? (apply ? applyProgramChange : declineProgramChange) : (apply ? acceptProgramEdit : declineProgramEdit))(x.c.id);
    if(x.c.status!=="pending") done++;
    delete ticks[x.id];
  });
  if(pgSh && pgSh.kind==="chg"){ if(pgChangeItems().length) pgPaint(); else pgClose(); }
  toast((apply ? "Applied " : "Declined ")+pgPlural(done, "change"));
}
PGA.apply=()=>pgResolve(true);
PGA.decline=()=>pgResolve(false);
PGS.chg=()=>{
  const L=pgChangeItems(), ticks=pgTicks(), n=L.filter(x=>ticks[x.id]).length;
  const body=L.length ? L.map(x=>{
    const c=x.c, danger=x.coach && c.op==="remove";
    const what=x.coach ? '<span class="what">'+(["remove","add","move"].indexOf(c.op)<0 ? esc(c.exercise)+' &middot; ' : '')+esc(describeChange(c))+'</span>'+(c.why ? '<i>'+esc(c.why)+'</i>' : '')
      : '<div class="what">'+changeSummaryHtml(c)+'</div>';
    return '<label class="pgtk'+(danger?' dng':'')+'"><input type="checkbox" data-pgc="tick" data-id="'+esc(x.id)+'"'+(ticks[x.id]?' checked':'')+'><span class="tt"><b>'+esc(x.coach ? c.session : programLabel(state.programs[c.programId]))+'</b>, from '+esc(x.coach ? "Coach" : c.from)+'<br>'+what+'</span></label>';
  }).join("") : '<div class="pgempty">Nothing is waiting.</div>';
  return pgHead("Changes waiting", L.length ? '<button class="pgb txt" data-pga="tickall">'+(L.every(x=>ticks[x.id]) ? "Untick all" : "Tick all")+'</button>' : "")
    + '<div class="pgsheet-b">'+body+'</div>'
    + (L.length ? '<div class="pgsheet-f"><button class="pgb" data-pga="decline"'+(n?'':' disabled')+'>Decline '+n+'</button><button class="pgb pri" data-pga="apply"'+(n?'':' disabled')+'>'+ico("check")+'Apply '+n+' ticked</button></div>'
      : '<div class="pgsheet-f"><button class="pgb pri" data-pga="close">Close</button></div>');
};

function renderEdit(){
  const t=editTarget(), u=pgU();
  if(u.route==="session" && !t.prog.sessions[u.key]) u.route=u.day ? "day" : "week";
  if(u.route==="day" && !u.day) u.route="week";
  document.getElementById("view").innerHTML=editHeaderHtml(t)
    + (u.route==="session" ? pgSessionHtml(t, u) : u.route==="day" ? pgDayHtml(t, u) : pgWeekHtml(t));
  syncTabButtons(); // the count just changed if we got here from apply/decline
  wireEditHeader(t);
  wireChangeButtons();
}

// A "group" of one exercise isn't a group - clear a groupId once only one
// member of it is left (e.g. after deleting the exercise that was its pair).
function cleanupSoloGroups(sessionKey){
  const arr=editProg().sessions[sessionKey].exercises;
  const counts={};
  arr.forEach(ex=>{ if(ex.groupId) counts[ex.groupId]=(counts[ex.groupId]||0)+1; });
  arr.forEach(ex=>{ if(ex.groupId && counts[ex.groupId]<2) delete ex.groupId; });
}
// Whether exercise i is linked to the one after it, and linking or unlinking them. Members of a
// superset are always adjacent, so joining merges the two neighbouring groups and leaving splits
// the group after i off.
function linkedToNext(arr, i){ return !!arr[i+1] && !!arr[i].groupId && arr[i].groupId===arr[i+1].groupId; }
function setLinkedToNext(sessionKey, i, on){
  const arr=editProg().sessions[sessionKey].exercises, a=arr[i], b=arr[i+1];
  if(!b || on===linkedToNext(arr, i)) return;
  if(on){
    const gid=a.groupId||b.groupId||"grp-"+Date.now();
    arr.forEach(x=>{ if(x.groupId && (x.groupId===a.groupId || x.groupId===b.groupId)) x.groupId=gid; });
    a.groupId=gid; b.groupId=gid;
  } else {
    const old=a.groupId, gid=old+"-b";
    for(let j=i+1; j<arr.length && arr[j].groupId===old; j++) arr[j].groupId=gid;
  }
  cleanupSoloGroups(sessionKey);
}
// Moves the contiguous block containing exercise `ref` (its whole superset
// group if it's grouped, otherwise just itself) up/down past the adjacent
// block, keeping grouped members adjacent - see exerciseBlocks().
function moveBlock(sessionKey, i, dir){
  const arr=editProg().sessions[sessionKey].exercises;
  const gid=arr[i].groupId;
  let lo=i, hi=i;
  if(gid){
    while(lo>0 && arr[lo-1].groupId===gid) lo--;
    while(hi<arr.length-1 && arr[hi+1].groupId===gid) hi++;
  }
  let oLo, oHi;
  if(dir<0){
    if(lo===0) return;
    oHi=lo-1; oLo=oHi;
    const ogid=arr[oHi].groupId;
    if(ogid){ while(oLo>0 && arr[oLo-1].groupId===ogid) oLo--; }
  } else {
    if(hi===arr.length-1) return;
    oLo=hi+1; oHi=oLo;
    const ogid=arr[oLo].groupId;
    if(ogid){ while(oHi<arr.length-1 && arr[oHi+1].groupId===ogid) oHi++; }
  }
  const thisBlock=arr.slice(lo,hi+1), otherBlock=arr.slice(oLo,oHi+1);
  const start=Math.min(lo,oLo);
  const newOrder = dir<0 ? thisBlock.concat(otherBlock) : otherBlock.concat(thisBlock);
  arr.splice(start, thisBlock.length+otherBlock.length, ...newOrder);
}
function move(ref,dir){
  const a=ref.split(":");
  moveBlock(a[0], +a[1], dir);
  saveEdit(); renderEdit();
}

// Common exercise names, so a brand-new account (no program, no logs yet) has
// a real list to pick from instead of a dropdown that starts completely empty
// and only grows once you've already typed something in yourself.
const COMMON_EXERCISES = [
  "Bench press","Incline bench press","Dumbbell bench press","Incline dumbbell press",
  "Chest fly","Cable crossover","Push-up","Dips",
  "Deadlift","Romanian deadlift","Pull-up","Chin-up","Lat pulldown","Barbell row",
  "Dumbbell row","Seated cable row","Face pull",
  "Squat","Front squat","Leg press","Leg extension","Leg curl","Lunge","Calf raise",
  "Hip thrust","Hip abduction","Hip adduction",
  "Overhead press","Dumbbell shoulder press","Lateral raise","Rear delt fly","Upright row",
  "Bicep curl","Hammer curl","Tricep pushdown","Tricep extension","Skull crusher",
  "Close-grip bench press",
  "Plank","Crunch","Hanging leg raise","Russian twist","Sit-up",
  "Running","Cycling","Rowing machine","Treadmill intervals","Elliptical"
];
let exDlgCtx=null;
const exDlg=document.getElementById("exDlg");
// Unique exercise names to offer as pick-from-list suggestions: common ones
// plus anything seen in the program or logged history (so the Add/Edit dialog
// avoids the spelling variants that fragment history for the same movement).
function exerciseLibrary(){
  const set={};
  COMMON_EXERCISES.forEach(n=>{ set[n]=true; });
  Object.keys(editProg().sessions).forEach(k=>{
    editProg().sessions[k].exercises.forEach(e=>{ if(e.name) set[e.name]=true; });
  });
  state.logs.forEach(l=>(l.entries||[]).forEach(e=>{ if(e.name) set[e.name]=true; }));
  return Object.keys(set).sort((a,b)=>a.toLowerCase()<b.toLowerCase()?-1:1);
}
// todayOnly: the same dialog, but the result goes into today's log form instead
// of the program (see the exSave handler).
function openExDlg(sessionKey,ei,todayOnly){
  exDlgCtx={sessionKey,ei,todayOnly:!!todayOnly};
  const editing = ei!=null;
  const ex = editing? editProg().sessions[sessionKey].exercises[ei]
    : {name:"",warmup:"",target:"3x8-12",cols:["Weight (kg)","Reps"],sets:3};
  exLibrary=exerciseLibrary(); hideExSuggest();
  const todayHint=document.getElementById("exTodayHint");
  if(todayHint) todayHint.hidden=!todayOnly;
  document.getElementById("exSave").textContent = todayOnly ? "Add for today" : "Save";
  // Only an existing programmed exercise can be removed or moved; Cancel stands in for Remove otherwise.
  const programmed=editing && !todayOnly, arr=programmed ? editProg().sessions[sessionKey].exercises : [];
  exRemoveArmed=false; paintExRemove();
  document.getElementById("exRemove").hidden=!programmed;
  document.getElementById("exCancel").hidden=programmed;
  ["exUp","exDown"].forEach(id=>{ document.getElementById(id).hidden=!programmed; });
  document.getElementById("exUp").disabled=ei===0;
  document.getElementById("exDown").disabled=ei===arr.length-1;
  // A superset joins an exercise to the next one, so the last exercise and a new one have no switch.
  document.getElementById("exSSRow").hidden=!(programmed && ei<arr.length-1);
  setKnob(document.getElementById("exSS"), programmed && linkedToNext(arr, ei));
  const who=state.people[state.activePerson];
  document.getElementById("exProgRow").hidden=!programmed;
  document.getElementById("exProgOn").checked=!programmed || progExOn(who, ex.name);
  document.getElementById("exProgLab").textContent="Progression targets for "+who;
  document.getElementById("exName").value=ex.name;
  document.getElementById("exWarmup").value=ex.warmup||"";
  // The selected person's own machine settings, not a field of the shared program.
  document.getElementById("exNotes").value=editing ? msGet(state.people[state.activePerson], ex.name) : "";
  document.getElementById("exNotesLab").childNodes[0].nodeValue=possessive(state.people[state.activePerson])+" machine settings (optional)";
  document.getElementById("exTarget").value=ex.target||"";
  document.getElementById("exSets").value=ex.sets||3;
  const parts=splitTarget(ex.target);
  document.getElementById("exRepMin").value=parts?parts.min:"";
  document.getElementById("exRepMax").value=parts?parts.max:"";
  document.getElementById("exTargetExtra").value=parts?parts.extra:(isLifting(ex)?(ex.target||"").replace(/^-$/,""):"");
  document.getElementById("exRest").value=ex.restSec?fmtMmSs(ex.restSec):"";
  document.getElementById("exStep").value=ex.step||"";
  document.getElementById("exCol0").value=ex.cols[0];
  document.getElementById("exCol1").value=ex.cols[1];
  document.getElementById("exCol2").value=ex.cols[2]||"";
  document.getElementById("exGarmin").checked = ex.garminRun===true;
  document.getElementById("exLoad").value = ex.load || "";
  document.getElementById("exBwPct").value = ex.bwPct || 100;
  document.getElementById("exLevels").value = (ex.levels||[]).join("\n");
  const timed=ex.timed||{};
  document.getElementById("exTimed").checked=isTimed(ex);
  document.getElementById("exHold").value=timed.holdSec?fmtMmSs(timed.holdSec):"";
  document.getElementById("exGrace").value=timed.graceSec?fmtMmSs(timed.graceSec):"";
  document.getElementById("exCountDown").checked=!!timed.countDown;
  document.getElementById("exAutoFill").checked=isTimed(ex) ? !!timed.autoFill : true;
  document.getElementById("exTimedBox").hidden=!isTimed(ex);
  syncLoadFields();
  syncTargetFields();
  exMusclesTouched = false;
  renderMuscleTags(document.getElementById("exMuscles"),
    (ex.muscles&&ex.muscles.length) ? ex.muscles : classifyMuscles(ex.name));
  exDlg.showModal();
}
// Tracks whether the user has manually touched the muscle pills for the
// exercise currently open in the dialog, so re-guessing on name changes
// doesn't clobber a deliberate choice.
let exMusclesTouched = false;
document.getElementById("exMuscles").onclick=e=>{
  const b=e.target.closest("button"); if(!b) return;
  exMusclesTouched = true;
  b.classList.toggle("sel");
};
// Name suggestions under the box: filter as you type, tap (or arrow keys and Enter) to fill. The
// native datalist is unreliable in an iPhone home-screen app.
let exLibrary=[], exSugIdx=-1;
const exNameEl=document.getElementById("exName"), exSuggestEl=document.getElementById("exSuggest");
function exSuggestions(text){
  const q=text.trim().toLowerCase(), starts=[], inside=[];
  if(!q) return [];
  exLibrary.forEach(n=>{ const at=n.toLowerCase().indexOf(q); if(at===0) starts.push(n); else if(at>0) inside.push(n); });
  return starts.concat(inside).filter(n=>n.toLowerCase()!==q).slice(0, 6);
}
function hideExSuggest(){ exSugIdx=-1; exSuggestEl.hidden=true; exSuggestEl.innerHTML=""; }
function paintExSuggest(){
  const list=exSuggestions(exNameEl.value);
  exSugIdx=-1; exSuggestEl.hidden=!list.length;
  exSuggestEl.innerHTML=list.map(n=>'<button type="button" role="option" data-n="'+esc(n)+'">'+esc(n)+'</button>').join("");
}
function pickExSuggest(name){ exNameEl.value=name; hideExSuggest(); exNameEl.dispatchEvent(new Event("input")); exNameEl.focus(); }
exNameEl.addEventListener("input", paintExSuggest);
exNameEl.addEventListener("blur", ()=>setTimeout(hideExSuggest, 150));
exNameEl.addEventListener("keydown", e=>{
  const opts=exSuggestEl.querySelectorAll("button");
  if(exSuggestEl.hidden || !opts.length) return;
  if(e.key==="Escape"){ e.preventDefault(); e.stopPropagation(); hideExSuggest(); return; }
  if(e.key==="Enter" && exSugIdx>=0){ e.preventDefault(); pickExSuggest(opts[exSugIdx].dataset.n); return; }
  if(e.key!=="ArrowDown" && e.key!=="ArrowUp") return;
  e.preventDefault();
  exSugIdx = e.key==="ArrowDown" ? (exSugIdx+1<opts.length ? exSugIdx+1 : -1) : (exSugIdx>-1 ? exSugIdx-1 : opts.length-1);
  opts.forEach((b,i)=>b.classList.toggle("sel", i===exSugIdx));
});
exSuggestEl.onmousedown=e=>e.preventDefault();
exSuggestEl.onclick=e=>{ const b=e.target.closest("button"); if(b) pickExSuggest(b.dataset.n); };
exNameEl.oninput=()=>{
  if(exMusclesTouched) return;
  renderMuscleTags(document.getElementById("exMuscles"),
    classifyMuscles(document.getElementById("exName").value));
};
// The % row only makes sense for a bodyweight movement (an assisted one is
// always all of you, minus the help), and the first column gets named for what
// the number means - "Added/Assist (kg)" was the ambiguity that started this.
function syncLoadFields(){
  document.getElementById("exBwPctRow").hidden = document.getElementById("exLoad").value!=="bw";
}
// Only on a deliberate change, never on open - re-titling someone's column just
// because they looked at the exercise would be rude.
document.getElementById("exLoad").onchange=()=>{
  syncLoadFields();
  const load=document.getElementById("exLoad").value;
  const col0=document.getElementById("exCol0");
  const generic=/^(weight \(kg\)|added\/assist \(kg\)|added \(kg\)|assist \(kg\)|)$/i.test(col0.value.trim());
  if(!generic) return; // a label someone wrote themselves is left alone
  col0.value = load==="bw" ? "Added (kg)" : load==="assist" ? "Assist (kg)" : "Weight (kg)";
};
document.getElementById("exCancel").onclick=()=>exDlg.close();
document.getElementById("exClose").onclick=()=>exDlg.close();
function setKnob(btn, on){ btn.classList.toggle("on", !!on); btn.setAttribute("aria-pressed", String(!!on)); }
document.getElementById("exSS").onclick=e=>setKnob(e.currentTarget, !e.currentTarget.classList.contains("on"));
// Remove asks twice: the first tap arms the button, the second removes.
let exRemoveArmed=false;
function paintExRemove(){
  const b=document.getElementById("exRemove");
  b.classList.toggle("arm", exRemoveArmed);
  b.textContent=exRemoveArmed ? "Tap again to remove" : "Remove";
}
document.getElementById("exRemove").onclick=()=>{
  const c=exDlgCtx; if(!c || c.ei==null || c.todayOnly) return;
  if(!exRemoveArmed){ exRemoveArmed=true; paintExRemove(); return; }
  editProg().sessions[c.sessionKey].exercises.splice(c.ei,1);
  cleanupSoloGroups(c.sessionKey);
  saveEdit(); exDlg.close(); renderEdit(); toast("Removed");
};
// Up and down move the exercise in the program straight away and keep the sheet on it.
function moveOpenExercise(dir){
  const c=exDlgCtx, arr=editProg().sessions[c.sessionKey].exercises, held=arr[c.ei];
  move(c.sessionKey+":"+c.ei, dir);
  c.ei=arr.indexOf(held);
  document.getElementById("exUp").disabled=c.ei===0;
  document.getElementById("exDown").disabled=c.ei===arr.length-1;
  document.getElementById("exSSRow").hidden=c.ei>=arr.length-1;
  setKnob(document.getElementById("exSS"), linkedToNext(arr, c.ei));
}
document.getElementById("exUp").onclick=()=>moveOpenExercise(-1);
document.getElementById("exDown").onclick=()=>moveOpenExercise(1);
// The - and + beside a number: each box's range, step and the value a blank one starts from.
const EX_STEPS={exSets:{min:1, max:12, step:1, start:3}, exRepMin:{min:1, max:100, step:1, start:8},
  exRepMax:{min:1, max:100, step:1, start:12}, exRest:{min:0, max:600, step:15, start:120}, exStep:{min:0, max:10, step:0.5, start:2.5}};
exDlg.addEventListener("click", e=>{
  const b=e.target.closest("[data-exstep]"); if(!b) return;
  const id=b.dataset.exstep, d=EX_STEPS[id], el=document.getElementById(id);
  const cur=id==="exRest" ? parseRest(el.value) : parseFloat(el.value);
  const v=Math.min(d.max, Math.max(d.min, cur ? cur+d.step*(+b.dataset.d) : d.start));
  el.value=id==="exRest" ? fmtMmSs(v) : (v || "");
  const lo=document.getElementById("exRepMin"), hi=document.getElementById("exRepMax");
  if(id==="exRepMin" && +hi.value && +hi.value<v) hi.value=v;
  if(id==="exRepMax" && +lo.value && +lo.value>v) lo.value=v;
});
document.getElementById("exPresetLift").onclick=()=>{
  document.getElementById("exCol0").value="Weight (kg)";
  document.getElementById("exCol1").value="Reps";
  document.getElementById("exCol2").value="";
  document.getElementById("exTimed").checked=false;
  syncTimedFields();
};
document.getElementById("exPresetRun").onclick=()=>{
  document.getElementById("exCol0").value="Distance (km)";
  document.getElementById("exCol1").value="Time (mm:ss)";
  document.getElementById("exCol2").value="Pace";
  document.getElementById("exTimed").checked=false;
  syncTimedFields();
};
document.getElementById("exPresetTimed").onclick=()=>{
  document.getElementById("exTimed").checked=true;
  syncTimedFields();
};
// A timed exercise is always weight + seconds, so the stopwatch knows which box to fill.
function syncTimedFields(){
  const on=document.getElementById("exTimed").checked;
  document.getElementById("exTimedBox").hidden=!on;
  if(on){
    if(!isLoadCol(document.getElementById("exCol0").value)) document.getElementById("exCol0").value="Weight (kg)";
    document.getElementById("exCol1").value="Time (s)";
    document.getElementById("exCol2").value="";
  }
  syncTargetFields();
}
document.getElementById("exTimed").onchange=syncTimedFields;
// Reps boxes for a lift (weight + reps columns), a free-text target for anything else.
function syncTargetFields(){
  const lift=isLifting({cols:[document.getElementById("exCol0").value, document.getElementById("exCol1").value]});
  ["exRepMinLab","exRepMaxLab","exExtraLab","exStepLab"].forEach(id=>{ document.getElementById(id).hidden=!lift; });
  document.getElementById("exTargetLab").hidden=lift;
}
["exCol0","exCol1"].forEach(id=>document.getElementById(id).addEventListener("input", syncTargetFields));
document.getElementById("exSave").onclick=()=>{
  const name=document.getElementById("exName").value.trim();
  if(!name){ toast("Name required"); return; }
  const cols=[document.getElementById("exCol0").value.trim()||"Weight (kg)",
              document.getElementById("exCol1").value.trim()||"Reps"];
  const c2=document.getElementById("exCol2").value.trim();
  if(c2) cols.push(c2);
  const settingsText=document.getElementById("exNotes").value.trim();
  const ex={ name, warmup:document.getElementById("exWarmup").value.trim(),
    target:"-",
    sets:Math.max(1,Math.min(12,+document.getElementById("exSets").value||3)),
    cols, muscles:readMuscleTags(document.getElementById("exMuscles")) };
  if(isLifting(ex)){
    let lo=+document.getElementById("exRepMin").value||0, hi=+document.getElementById("exRepMax").value||lo;
    if(lo && hi<lo){ const x=lo; lo=hi; hi=x; }
    ex.target=joinTarget(ex.sets, lo, hi, document.getElementById("exTargetExtra").value.trim());
  } else ex.target=document.getElementById("exTarget").value.trim()||"-";
  const restSec=parseRest(document.getElementById("exRest").value);
  if(restSec) ex.restSec=restSec;
  const step=parseFloat(document.getElementById("exStep").value);
  if(step>0 && isLifting(ex)) ex.step=Math.min(10, step);
  const levels=document.getElementById("exLevels").value.split(/\r?\n/).map(l=>l.trim()).filter((l, i, all)=>l && all.indexOf(l)===i);
  if(levels.length && isLifting(ex)) ex.levels=levels;
  if(document.getElementById("exGarmin").checked) ex.garminRun=true;
  if(document.getElementById("exTimed").checked){
    ex.timed={};
    const hold=parseRest(document.getElementById("exHold").value), grace=parseRest(document.getElementById("exGrace").value);
    if(hold) ex.timed.holdSec=hold;
    if(grace) ex.timed.graceSec=grace;
    if(document.getElementById("exCountDown").checked) ex.timed.countDown=true;
    if(document.getElementById("exAutoFill").checked) ex.timed.autoFill=true;
  }
  const load=document.getElementById("exLoad").value;
  if(load){
    ex.load=load;
    if(load==="bw"){
      const pct=Math.max(1, Math.min(100, +document.getElementById("exBwPct").value||100));
      if(pct!==100) ex.bwPct=pct;
    }
  }
  // Today only: straight into the log form's extras, never into the program.
  if(exDlgCtx.todayOnly){
    ex.todayOnly=true;
    const key=draftKey();
    if(!formExtras[key]) formExtras[key]=[];
    formExtras[key].push(ex);
    saveDrafts(); exDlg.close(); renderView();
    toast("Added "+ex.name+" for today");
    return;
  }
  // Settings are the selected person's, keyed by name. A rename carries everyone's
  // settings to the new name unless that name already has its own.
  const who=state.people[state.activePerson];
  const oldName=(exDlgCtx.ei!=null && !exDlgCtx.todayOnly) ? (editProg().sessions[exDlgCtx.sessionKey].exercises[exDlgCtx.ei]||{}).name : null;
  if(oldName && oldName!==name) Object.keys(state.machineSettings||{}).forEach(pn=>{
    const by=state.machineSettings[pn];
    if(by[oldName] && !by[name]) by[name]=Object.assign({}, by[oldName], {updatedAt:Date.now()});
  });
  if(oldName && oldName!==name) Object.keys(state.progression||{}).forEach(pn=>{
    const by=state.progression[pn].ex;
    if(by && by[oldName] && !by[name]) by[name]=Object.assign({}, by[oldName], {updatedAt:Date.now()});
  });
  // Write only what was actually edited in the box: compare against what the dialog
  // opened with (the OLD name's settings on a rename). Comparing against the new
  // name wrote an untouched empty box over that name's existing settings - renaming
  // "Seated cable row" to "Seated row" wiped Seated row's "7".
  const shown=oldName ? msGet(who, oldName) : (exDlgCtx.ei!=null ? msGet(who, name) : "");
  if(settingsText!==shown) msSet(who, name, settingsText);
  const arr=editProg().sessions[exDlgCtx.sessionKey].exercises;
  if(exDlgCtx.ei!=null){
    // Editing rebuilds the exercise object from scratch - carry its superset
    // membership over, or the edited exercise silently drops out of the group
    // (leaving its old groupmates rendered as a solo "superset" of one).
    const old=arr[exDlgCtx.ei];
    if(old && old.groupId) ex.groupId=old.groupId;
    arr[exDlgCtx.ei]=ex;
  } else arr.push(ex);
  cleanupSoloGroups(exDlgCtx.sessionKey);
  if(exDlgCtx.ei!=null) setLinkedToNext(exDlgCtx.sessionKey, exDlgCtx.ei, document.getElementById("exSS").classList.contains("on"));
  const progOn=document.getElementById("exProgOn").checked;
  if(exDlgCtx.ei!=null && progOn!==progExOn(who, name)) progSet(who, name, progOn);
  saveEdit(); exDlg.close(); renderEdit(); toast("Saved");
};

const setDlg=document.getElementById("settingsDlg");
// The Profile switches, in the order the dialog lists them: key, name, and the line behind its (i).
const FEATURE_ROWS=[
  ["progression","Progression targets","Shows the weight and reps to aim for in each set, worked out from your last sessions. Each exercise can be switched off under its wrench."],
  ["food","Food and calories","Shows the Food pane and today's food on Home, with your calorie and protein targets. Meals come from the Home Hub."],
  ["body","Tape and body measures","Shows bodyweight, weigh-ins, scale import and the four-weekly tape measurements. Your goals stay either way."],
  ["garmin","Garmin and coach","Shows watch data (heart rate, sleep, 5k estimate, run import) and the coach's notes, targets and questions. Turn off if you don't use a watch or a coach."]];
const featBox=key=>document.getElementById("pFeat-"+key);
document.querySelectorAll("#featRows [data-feat]").forEach(el=>{
  const r=FEATURE_ROWS.find(x=>x[0]===el.dataset.feat);
  el.innerHTML='<div class="sw-head"><label class="sw-name" for="pFeat-'+r[0]+'">'+r[1]+'</label>'
    + '<button type="button" class="info-btn" data-info aria-expanded="false" aria-label="About '+r[1]+'">'+ico("info")+'</button>'
    + '<input type="checkbox" class="sw-box" id="pFeat-'+r[0]+'"></div>'
    + '<div class="hint sw-info" hidden>'+esc(r[2])+'</div>';
  el.querySelector("[data-info]").onclick=e=>{
    const info=el.querySelector(".sw-info");
    info.hidden=!info.hidden;
    e.currentTarget.setAttribute("aria-expanded", String(!info.hidden));
  };
  featBox(r[0]).onchange=showFeatureSubs;
});
// The fields that belong to a switch (targets under Food, the brief under Garmin) show while it is on.
function showFeatureSubs(){
  document.querySelectorAll("#featRows [data-sub]").forEach(el=>{ el.hidden=!featBox(el.dataset.sub).checked; });
}
function setSettingsTab(tab){
  document.querySelectorAll("#setTabs [data-set-tab]").forEach(b=>b.classList.toggle("active", b.dataset.setTab===tab));
  document.getElementById("setProfile").hidden=tab!=="profile";
  document.getElementById("setAdmin").hidden=tab!=="admin";
  if(tab==="admin") renderAdminGate();
}
// The family PIN keeps Admin behind a code: state.adminPin = {salt, hash, updatedAt}, the hash being
// SHA-256 of the salt bytes followed by the PIN, in hex. Unlocked only until the dialog closes.
let adminUnlocked=false;
const PIN_RE=/^\d{4,6}$/;
const hasPin=()=>!!(state.adminPin && state.adminPin.hash);
const hexOf=bytes=>Array.from(bytes, b=>b.toString(16).padStart(2,"0")).join("");
function pinHash(saltHex, pin){
  const salt=new Uint8Array(((saltHex||"").match(/../g)||[]).map(h=>parseInt(h,16))), digits=new TextEncoder().encode(pin);
  const all=new Uint8Array(salt.length+digits.length); all.set(salt); all.set(digits, salt.length);
  return crypto.subtle.digest("SHA-256", all).then(d=>hexOf(new Uint8Array(d)));
}
function pinMatches(pin){ return pinHash(state.adminPin.salt, pin).then(h=>h===state.adminPin.hash); }
function storePin(pin){
  const salt=hexOf(crypto.getRandomValues(new Uint8Array(16)));
  return pinHash(salt, pin).then(hash=>{ state.adminPin={salt, hash, updatedAt:Date.now()}; save(); autoSync(); });
}
// Both PIN forms ask for the PIN twice when setting one: returns the reason it is not good, or "".
function pinProblem(pin, again){
  if(!window.crypto || !crypto.subtle) return "A PIN needs a secure (https) page.";
  if(!PIN_RE.test(pin)) return "Use 4 to 6 digits.";
  return pin===again ? "" : "The two PINs differ.";
}
function showPinError(id, msg){ const el=document.getElementById(id); el.textContent=msg; el.hidden=!msg; }
function renderAdminGate(){
  const gate=document.getElementById("adminGate");
  gate.hidden=adminUnlocked;
  document.getElementById("adminBody").hidden=!adminUnlocked;
  if(adminUnlocked) return;
  const setting=!hasPin(), field=(id,label)=>'<label class="fld" style="margin-bottom:8px">'+label
    + '<input id="'+id+'" type="password" inputmode="numeric" maxlength="6" autocomplete="off"></label>';
  gate.innerHTML='<div class="sec-title">'+ico("lock")+(setting?'Set a family PIN':'Admin is locked')+'</div>'
    + '<div class="hint" style="margin:0 0 10px">'+(setting
      ? 'Admin holds backup, sync and delete. Choose 4 to 6 digits. Everyone who uses this app needs the PIN to open Admin, and it syncs to every phone.'
      : 'Enter the family PIN to open Admin.')+'</div>'
    + field("pinIn", setting?'New PIN':'PIN') + (setting?field("pinIn2",'Type it again'):'')
    + '<div class="hint pin-err" id="pinErr" hidden></div>'
    + '<div class="row"><button class="btn btn-primary grow" id="pinGo">'+(setting?'Set PIN':'Unlock')+'</button></div>';
  const open=()=>{ adminUnlocked=true; renderAdminGate(); };
  const go=()=>{
    const pin=document.getElementById("pinIn").value;
    if(setting){
      const bad=pinProblem(pin, document.getElementById("pinIn2").value);
      if(bad) return showPinError("pinErr", bad);
      storePin(pin).then(()=>{ toast("PIN set"); open(); });
    } else pinMatches(pin).then(ok=>{ if(ok) open(); else { document.getElementById("pinIn").value=""; showPinError("pinErr","Wrong PIN."); } });
  };
  document.getElementById("pinGo").onclick=go;
  gate.querySelectorAll("input").forEach(i=>i.onkeydown=e=>{ if(e.key==="Enter") go(); });
}
document.getElementById("pinChange").onclick=()=>{
  const old=document.getElementById("pinOld").value, pin=document.getElementById("pinNew").value, bad=pinProblem(pin, document.getElementById("pinNew2").value);
  if(bad) return showPinError("pinChangeErr", bad);
  pinMatches(old).then(ok=>{
    if(!ok) return showPinError("pinChangeErr", "The current PIN is wrong.");
    storePin(pin).then(()=>{
      ["pinOld","pinNew","pinNew2"].forEach(id=>{ document.getElementById(id).value=""; });
      showPinError("pinChangeErr", ""); document.getElementById("pinCfg").open=false; toast("PIN changed");
    });
  });
};
document.querySelectorAll("#setTabs [data-set-tab]").forEach(b=>b.onclick=()=>setSettingsTab(b.dataset.setTab));
// Who is on this device and what each has switched off. Read only: the switches are per person, set on their Profile.
function renderAccountList(){
  const named=state.people.filter(Boolean);
  document.getElementById("accountList").innerHTML = named.length ? named.map(n=>{
    const off=FEATURE_ROWS.filter(r=>!featOn(n,r[0])).map(r=>r[1]);
    return '<div class="log-row" style="padding:5px 0;border-bottom:1px solid var(--line);gap:8px"><div>'
      + '<span class="pill" data-sw="'+personSwatch(n)+'">'+esc(n)+'</span> '
      + '<span class="ex-meta">'+(off.length?'Off: '+esc(off.join(", ")):'Everything on')+'</span></div>'
      + (n===state.people[state.activePerson]?'<span class="ex-meta">shown now</span>':'')+'</div>';
  }).join("") : '<div class="hint" style="margin:0">No accounts yet.</div>';
}
// The sessions that belong to one person, as the program holds them. Read only.
function renderProgramOwners(){
  const by={};
  progOf().order.forEach(k=>{ const s=progOf().sessions[k]; if(s && s.person) (by[s.person]||(by[s.person]=[])).push(s.name); });
  const who=Object.keys(by);
  document.getElementById("programOwners").innerHTML = who.length
    ? 'Sessions offered to one person only:'+who.map(n=>'<br><b>'+esc(n)+'</b> - '+by[n].map(esc).join(", ")).join("")
    : 'Every session is offered to everyone.';
}
document.getElementById("settingsBtn").onclick=()=>{
  // Settings are person-specific: edit the selected person; switch person to edit the other.
  const i=state.activePerson;
  document.getElementById("setWho").textContent="· "+(state.people[i]||"");
  document.getElementById("pName").value=state.people[i]||"";
  const otherColor = state.people[1-i] ? state.colors[1-i] : null;
  renderSwatchPicker(document.getElementById("pColor"), (state.colors&&state.colors[i])||"navy", otherColor);
  wireSwatchPicker(document.getElementById("pColor"));
  document.getElementById("pWeight").value=(state.weights&&state.weights[i])||"";
  document.getElementById("pGoals").value=(state.goals&&state.goals[i])||"";
  const nt=foodTarget(state.people[i]);
  document.getElementById("pKcal").value=nt.kcal||"";
  document.getElementById("pProtein").value=nt.protein||"";
  const tNote=document.getElementById("pTargetNote");
  tNote.textContent=nt.source ? (nt.source==="hub" ? "Set by the Home Hub on "+nt.weekOf+". "+(nt.reason||"")+" " : "")
    +"An edit here lasts until the hub's next Monday update." : "";
  tNote.hidden=!nt.source;
  FEATURE_ROWS.forEach(r=>{ featBox(r[0]).checked=featOn(state.people[i], r[0]); });
  document.querySelectorAll("#featRows .sw-info").forEach(el=>el.hidden=true);
  document.querySelectorAll("#featRows [data-info]").forEach(b=>b.setAttribute("aria-expanded","false"));
  showFeatureSubs();
  document.getElementById("pWeightLab").childNodes[0].nodeValue=possessive(state.people[i])+" bodyweight (kg)";
  document.getElementById("pGoalsLab").childNodes[0].nodeValue=possessive(state.people[i])+" goals";
  const sc=loadSync();
  document.getElementById("ghRepo").value=sc.repo||"";
  document.getElementById("ghPath").value=sc.path||"";
  document.getElementById("ghToken").value=sc.token||"";
  setSyncStatus(sc.repo&&sc.token ? "Configured for "+sc.repo+(sc.sha?" · last synced OK":"") : "Not configured.");
  renderFamilyStorage();
  // The sync fields are only worth showing when there is nothing to show instead.
  document.getElementById("ghCfg").open = !(sc.repo&&sc.token);
  document.getElementById("sugText").value="";
  renderSuggestions();
  renderNotSetupList();
  renderAccountList();
  renderProgramOwners();
  showAppVersion();
  adminUnlocked=false;
  setSettingsTab("profile");
  setDlg.showModal();
  // Only once the dialog is actually on screen - autoGrow reads scrollHeight,
  // which is 0 while it's still hidden.
  autoGrow(document.getElementById("pGoals"));
};
// Goals are a list, not a sentence ("squat 100kg, sub-25 5k, stay injury-free"),
// but the box was a fixed two rows with the overflow hidden, so anything past
// the second line scrolled out of sight as you typed it. Grow to fit, same as
// the warm-up/cool-down and machine-settings notes. The inline min-height stays
// as the floor so an empty box doesn't collapse to one line.
document.getElementById("pGoals").addEventListener("input", function(){ autoGrow(this); });
// What this device/account doesn't have set up yet, vs. what is already
// running elsewhere. None of it is code-gated per account - it's all
// laptop-side setup (MCP servers, tokens) any account can get the same way.
function renderNotSetupList(){
  const el=document.getElementById("notSetupList"); if(!el) return;
  const sync=loadSync();
  const syncOk=sbOn() || !!(sync.repo && sync.token);
  el.innerHTML =
      '<p style="margin:0 0 8px">'+(syncOk
        ?'<b>Cloud sync</b> - '+(sbOn() ? 'family storage is connected' : 'configured')+' on this device.'
        :'<b>Cloud sync</b> - not set up on this device. Needs a private GitHub repo + access token (above).')+'</p>'
    + '<p style="margin:0 0 8px"><b>Garmin auto-import</b> - not set up. Needs its own MCP server, a Garmin login, and a scheduled sync job on a laptop running Claude Code (see mcp-garmin/README.md).</p>'
    + '<p style="margin:0 0 8px"><b>AI coaching</b> - not set up. Needs the coaching MCP server, plus someone running a coaching chat for you (see prompts/coaching.md in the Training-Data docs).</p>'
    + '<div class="hint" style="margin:0">This device supports up to <b>2 accounts</b>. A third person needs their own separate device/install.</div>';
}
// A suggestion's statuses: "proposed" (the coach raised it, nobody has decided yet)
// -> "open" (approved, so the dev chat should action it) -> "done". "declined" is the
// other end state and is deliberately distinct from "done": it means someone said no,
// which the coach reads so it doesn't raise the same thing again.
// How far along a suggestion is, so a sync can't walk a decision backwards. An
// absent status is an old record from before the coach could propose anything, which
// only ever meant "open".
function sugRank(status){
  return {proposed:0, open:1, declined:2, done:2}[status||"open"] || 0;
}
function sugRow(s, buttons){
  const who = s.source==="coach"
    ? '<b class="pill">&#129504; Coach</b>'
    : '<b class="pill" data-sw="'+personSwatch(s.person)+'">'+esc(s.person||"?")+'</b>';
  return '<div class="log-row" style="padding:3px 0;border-bottom:1px solid var(--line);gap:8px">'
    + '<div style="font-size:13px">'+who+' '+esc(s.text)
    + (s.why?'<div class="ex-meta">'+esc(s.why)+'</div>':"")
    + (s.about?'<div class="ex-meta">about: '+esc(s.about)+'</div>':"")
    + '</div>'+buttons+'</div>';
}
function renderSuggestions(){
  const list=document.getElementById("sugList"); if(!list) return;
  const all=(state.suggestions||[]).filter(s=>s&&s.status!=="done"&&s.status!=="declined");
  const proposed=all.filter(s=>s.status==="proposed").slice().reverse();
  const open=all.filter(s=>s.status!=="proposed").slice().reverse();
  let html="";
  if(proposed.length){
    html+='<div class="hint" style="margin:0 0 4px">&#129504; <b>'+proposed.length
      + ' from your coach</b>, waiting on you - approve to have it filed on Friday, or decline it.</div>'
      + proposed.map(s=>sugRow(s,
          '<div class="row" style="gap:4px;flex:none;flex-wrap:nowrap">'
          + '<button class="mini" data-sugok="'+s.id+'" title="Approve - filed as a GitHub issue on Friday" style="color:var(--good)">&#10003;</button>'
          + '<button class="mini" data-sugno="'+s.id+'" title="Decline - the coach won\'t raise it again">&#10005;</button></div>')).join("");
  }
  html += open.length
    ? '<div class="hint" style="margin:'+(proposed.length?'8px':'0')+' 0 4px">'+open.length
      + ' pending - filed as GitHub issues on Friday</div>'
      + open.map(s=>sugRow(s, '<button class="mini" data-sugdel="'+s.id+'" title="Mark as done" style="color:var(--good)">&#10003;</button>')).join("")
    : (proposed.length?'':'<div class="hint" style="margin:0">No suggestions yet.</div>');
  list.innerHTML=html;
  // Mark done rather than deleting. A deleted row was resurrected by the very
  // next sync - mergeInData unions in any remote suggestion missing locally -
  // so dismissals never stuck. A local "done" is the tombstone: it hides the
  // row, blocks the re-add, and is re-asserted on every push, so it stays
  // cleared even if another device pushed an older "open" copy. "declined"
  // behaves the same way, for the same reason.
  const setStatus=(id,status,msg)=>{
    const s=(state.suggestions||[]).find(x=>String(x.id)===String(id));
    if(s){ s.status=status; s[status==="open"?"approvedAt":"doneAt"]=new Date().toISOString(); }
    save(); renderSuggestions(); autoSync(); toast(msg);
  };
  list.querySelectorAll("[data-sugdel]").forEach(b=>b.onclick=()=>setStatus(b.dataset.sugdel,"done","Marked done"));
  list.querySelectorAll("[data-sugok]").forEach(b=>b.onclick=()=>setStatus(b.dataset.sugok,"open","Approved - it gets filed on Friday"));
  list.querySelectorAll("[data-sugno]").forEach(b=>b.onclick=()=>setStatus(b.dataset.sugno,"declined","Declined"));
}
document.getElementById("sugSend").onclick=()=>{
  const t=document.getElementById("sugText").value.trim();
  if(!t){ toast("Type a suggestion first"); return; }
  if(!Array.isArray(state.suggestions)) state.suggestions=[];
  state.suggestions.push({id:Date.now(), person:state.people[state.activePerson], date:todayStr(), text:t, status:"open"});
  save(); document.getElementById("sugText").value=""; renderSuggestions(); autoSync(); toast("Suggestion added");
};
// Auto-save the selected person's name / bodyweight / goals whenever the
// dialog closes (X, Done, Esc or backdrop) - no explicit Save button.
// Set right before a programmatic setDlg.close() that shouldn't trigger the
// normal auto-save-on-close (e.g. deleteAccount(), which already made its own
// change and would otherwise have the stale form fields overwrite it).
let skipSettingsSave=false;
function saveSettingsPerson(){
  if(skipSettingsSave){ skipSettingsSave=false; return; }
  // Preserve any in-progress log entry: closing settings re-renders the view, and
  // without capturing first the half-filled form was wiped (“going into settings
  // then back to log clears the log”).
  captureDraft();
  const i=state.activePerson;
  if(!Array.isArray(state.weights)) state.weights=["",""];
  if(!Array.isArray(state.goals)) state.goals=["",""];
  if(!Array.isArray(state.colors)) state.colors=["",""];
  const nm=(document.getElementById("pName").value||"").trim();
  if(nm && nm!==state.people[i]){
    // Renaming an existing account orphans its history (data is keyed by
    // name) - warn, same as the Delete-account confirm. A first-time name
    // (state.people[i] currently empty) needs no warning - nothing to orphan.
    const wasNamed=!!state.people[i];
    if(!wasNamed || confirm("Rename "+state.people[i]+" to \""+nm+"\"? Future logs save under the new name - history logged under \""+state.people[i]+"\" stays saved but won't show as this account's anymore unless you rename back to it exactly."))
      { if(wasNamed) renameInPrograms(state.people[i], nm); state.people[i]=nm; }
  }
  const prevWeight=(state.weights[i]||"").trim();
  state.colors[i]=readSwatchPicker(document.getElementById("pColor"));
  state.weights[i]=(document.getElementById("pWeight").value||"").trim();
  state.goals[i]=(document.getElementById("pGoals").value||"").trim();
  const num=id=>{ const v=Math.round(parseFloat(document.getElementById(id).value)); return v>0 ? v : null; };
  const kcalT=num("pKcal"), proteinT=num("pProtein"), oldT=foodTarget(state.people[i]);
  if(state.people[i] && (kcalT!==(oldT.kcal||null) || proteinT!==(oldT.protein||null))){
    // Keeps the Home Hub's fields. A manual edit stands until the hub's next Monday update.
    const at=Date.now(), weekOf=localMondayStr(at);
    const history=(Array.isArray(oldT.history) ? oldT.history : []).concat([{weekOf:weekOf, kcal:kcalT, protein:proteinT, source:"manual", at:at}]);
    state.nutritionTargets[state.people[i]]=Object.assign({}, oldT, {kcal:kcalT, protein:proteinT, source:"manual", weekOf:weekOf, history:history, updatedAt:at});
  }
  if(state.people[i]) FEATURE_ROWS.forEach(r=>{ if(featBox(r[0]).checked!==featOn(state.people[i], r[0])) featSet(state.people[i], r[0], featBox(r[0]).checked); });
  // Only record a bodyweight when the number was actually edited. This used to run on
  // every settings close, so merely opening Settings on a new day stamped that day with
  // the unchanged weight and the trend chart gained a flat point daily. Weigh-ins should
  // come from a deliberate entry - here, the Body tab, or a scale import.
  const kg=parseFloat(state.weights[i]);
  if(!isNaN(kg) && state.weights[i]!==prevWeight) addBodyweight(state.people[i], localDateStr(), kg);
  save(); renderPeople(); renderView();
}
setDlg.addEventListener("close", saveSettingsPerson);
setDlg.addEventListener("close", ()=>{ adminUnlocked=false; });
document.getElementById("settingsClose").onclick=()=>setDlg.close();
document.getElementById("settingsClose2").onclick=()=>setDlg.close();
document.getElementById("guideBtn").onclick=()=>{ setDlg.close(); switchTab("help"); };
document.getElementById("ghSaveCfg").onclick=()=>{
  const cfg=loadSync();
  const repo=document.getElementById("ghRepo").value.trim(), path=document.getElementById("ghPath").value.trim()||"data.json";
  if(cfg.repo!==repo || cfg.path!==path) delete cfg.sha;
  cfg.repo=repo;
  cfg.path=path;
  cfg.token=document.getElementById("ghToken").value.trim();
  saveSyncCfg(cfg);
  setSyncStatus(cfg.repo&&cfg.token ? "Saved. Ready to sync "+cfg.repo : "Saved (repo + token needed to sync).");
  toast("Sync settings saved");
};
document.getElementById("ghSyncBtn").onclick=()=>{
  // Persist whatever's in the fields first, then sync.
  document.getElementById("ghSaveCfg").click();
  syncNow();
};
// Clearing the program is the one destructive action that reaches off this
// device. saveProgram() stamps a fresh updatedAt and pushes immediately, and the
// other phone's next sync sees the newer stamp and adopts the empty program
// (see mergeInData) - so one mis-tap here empties both phones, and the store's
// copy is gone too, leaving nothing to restore from. Hence: a backup file first,
// and then the word typed out in full.
document.getElementById("resetProgram").onclick=()=>{
  if(!confirm("Clear the whole program?\n\n"
    + "• Every session and exercise is removed - you start from an empty Program tab.\n"
    + "• This syncs: it empties this program on every phone that has it, and for everyone who shares it.\n"
    + "• There is no undo.\n"
    + "• Your logged history, bodyweights and coaching notes are not touched.\n\n"
    + "A backup file is downloaded first.")) return;
  if(!exportData()){ toast("Backup failed - program not cleared"); return; }
  if((prompt("Backup saved. To confirm, type RESET below.")||"").trim().toUpperCase()!=="RESET"){
    toast("Cancelled - program unchanged"); return;
  }
  const prog=progOf();
  prog.order=[]; prog.sessions={};
  curSession=undefined;
  // renderView() sends you to Program when there are no sessions, which is the
  // only tab that works from here (and where + Add session lives).
  saveProgram(); setDlg.close(); renderView(); toast("Program cleared");
};
document.getElementById("deleteAccount").onclick=()=>{
  const i=state.activePerson, nm=state.people[i];
  if(!confirm("Remove "+possessive(nm)+" account from this device? Their logged history, bodyweight and coaching notes stay saved under \""+nm+"\" - re-adding an account with the exact same name later reconnects them - but they'll need to create an account again to log anything.")) return;
  state.people[i]=""; state.colors[i]=""; state.weights[i]=""; state.goals[i]="";
  save(); skipSettingsSave=true; setDlg.close();
  renderPeople(); renderView();
  toast(nm+"'s account removed");
};

const importDlg=document.getElementById("importDlg");
function exportPayload(){
  return {version:1, exportedAt:new Date().toISOString(),
    people:state.people, weights:state.weights, goals:state.goals, coaching:state.coaching,
    suggestions:state.suggestions,
    programChanges:state.programChanges, meals:state.meals, nutritionTargets:state.nutritionTargets, bodyProfile:state.bodyProfile, dayMarks:state.dayMarks, measurements:state.measurements,
    bodyweights:state.bodyweights, hrZones:state.hrZones, racePredictions:state.racePredictions,
    limiters:state.limiters, machineSettings:state.machineSettings, progression:state.progression, features:state.features, adminPin:state.adminPin, coachQuestions:state.coachQuestions, programs:state.programs, programIds:state.programIds, program:progOf(state.people.find(Boolean)||""), logs:state.logs,
    deletedLogs:state.deletedLogs, deletedBodyweights:state.deletedBodyweights, deletedMeals:state.deletedMeals};
}
// Logs union by id in mergeInData, so a plain delete only lasts until the other
// phone pushes its copy back - saves removed centrally were back within a
// sync. The id is the tombstone: it's
// kept for ever, re-asserted on every push, and blocks the re-add. Same trick as
// the "done" flag on suggestions (see renderSuggestions).
function deletedLogIds(){ return new Set((state.deletedLogs||[]).map(String)); }
function tombstoneLogs(ids){
  if(!Array.isArray(state.deletedLogs)) state.deletedLogs=[];
  const gone=deletedLogIds(), drop=new Set(ids.map(String));
  ids.forEach(function(id){ if(!gone.has(String(id))){ state.deletedLogs.push(id); gone.add(String(id)); } });
  state.logs=state.logs.filter(function(l){ return l && !drop.has(String(l.id)); });
}
function tombstoneLog(id){ tombstoneLogs([id]); }
// The same tombstone for weigh-ins, with one difference: a log id is never reused, but a
// person+date is - delete a wrong weight and you may well re-weigh that morning. So the
// tombstone carries `deletedAt` (ms epoch) and only beats rows edited no later than that:
// the stale copy any other writer still holds loses, a fresh weigh-in for the day wins.
// Unstamped rows count as 0, so they always lose to a tombstone.
function bwTombstone(person, date){ return (state.deletedBodyweights||[]).find(function(t){ return t && t.person===person && t.date===date; }); }
function bwIsDeleted(b){ var t=bwTombstone(b.person, b.date); return !!t && !((+b.updatedAt||0) > (+t.deletedAt||0)); }
// Meals deleted in the Home Hub (Training-Data/docs/home-hub-link.md, deletedMeals): a meal is gone
// when its tombstone is at least as new as its updatedAt. Only the hub deletes meals.
function mealTombstone(id){ return (state.deletedMeals||[]).find(function(t){ return t && t.id===id; }); }
function mealIsDeleted(m){ var t=mealTombstone(m.id); return !!t && !((+m.updatedAt||0) > (+t.deletedAt||0)); }
function tombstoneMeal(id, at){
  if(!Array.isArray(state.deletedMeals)) state.deletedMeals=[];
  var t=mealTombstone(id);
  if(t){ if(at>(+t.deletedAt||0)) t.deletedAt=at; } else state.deletedMeals.push({id:id, deletedAt:at});
  state.meals=(state.meals||[]).filter(function(m){ return !(m && m.id===id && mealIsDeleted(m)); });
}
function tombstoneBodyweight(person, date, at){
  if(!Array.isArray(state.deletedBodyweights)) state.deletedBodyweights=[];
  if(at==null) at=Date.now();
  var t=bwTombstone(person, date);
  if(t){ if(at>(+t.deletedAt||0)) t.deletedAt=at; } else state.deletedBodyweights.push({person:person, date:date, deletedAt:at});
  var before=state.bodyweights.length;
  clearCaches();
  state.bodyweights=state.bodyweights.filter(function(b){ return !(b.person===person && b.date===date && bwIsDeleted(b)); });
  if(state.bodyweights.length!==before){ var pi=state.people.indexOf(person); if(pi>=0){ var lb=latestBw(person); state.weights[pi]=lb?String(lb.kg):""; } }
}
// Merge one shared record (a log, a meal) that both sides may have edited.
//
// This used to be `state.logs[i] = incoming` - the store's copy replaced ours
// outright. That silently destroyed any local edit not yet pushed: add a note to an
// already-saved session, sync, and the note was gone from the phone and written back
// to the store as empty, because syncNow pulls and merges before it pushes. It lost
// a note that no commit in the store had ever held.
//
// "Local always wins" is not the fix either: mcp-garmin writes HR, zones, cadence and
// splits into logs remotely and the phones have to receive those. Both sides are
// legitimate writers, so this needs an actual conflict rule.
//
// The rule: whoever edited more recently wins, per `updatedAt`, which every writer now
// stamps. If we are newer, every key we hold stands - including one we deliberately
// cleared - and we still adopt keys we simply don't have, which is how Garmin
// enrichment lands on a session whose note was edited offline. Records written before
// `updatedAt` existed carry no stamp, and two unstamped sides fall back to the old
// "incoming wins" so nothing regresses. On top of all that, an absent or empty
// incoming field never erases something we hold - that guard alone would have saved
// the note, since the store's copy had no `feedback` key at all.
function mergeRecord(mine, theirs){
  var mineAt=+mine.updatedAt||0, theirsAt=+theirs.updatedAt||0;
  var mineIsNewer = mineAt>theirsAt;
  var changed=false;
  Object.keys(theirs).forEach(function(k){
    if(k==="updatedAt") return;
    var tv=theirs[k], mv=mine[k];
    if(tv===mv) return;
    if(mineIsNewer && Object.prototype.hasOwnProperty.call(mine,k)) return;
    if((tv==null || tv==="") && mv!=null && mv!=="") return;
    mine[k]=tv; changed=true;
  });
  if(theirsAt>mineAt) mine.updatedAt=theirsAt;
  return changed;
}

// Incoming records by id: unknown ones are added, known ones merged by mergeRecord.
function upsertById(list, incoming, skip){
  const byId={}, n={added:0, updated:0};
  list.forEach(function(x,i){ if(x) byId[x.id]=i; });
  incoming.forEach(function(x){
    if(!x || skip(x)) return;
    if(byId[x.id]!=null){ if(mergeRecord(list[byId[x.id]], x)) n.updated++; }
    else { byId[x.id]=list.length; list.push(x); n.added++; }
  });
  return n;
}
function overwritePerPerson(key, incoming){
  if(!incoming || typeof incoming!=="object") return;
  if(!state[key]) state[key]={};
  Object.keys(incoming).forEach(function(p){ state[key][p]=incoming[p]; });
}
function mergeLogs(data, tally){
  // Replay the other device's deletions before the union below, or a log it deleted
  // and we still hold gets treated as ours and pushed straight back.
  if(Array.isArray(data.deletedLogs) && data.deletedLogs.length) tombstoneLogs(data.deletedLogs);
  if(Array.isArray(data.logs)){
    const gone=deletedLogIds();
    const n=upsertById(state.logs, data.logs, function(l){ return gone.has(String(l.id)); });
    tally.added+=n.added; tally.updated+=n.updated;
  }
}
function mergeWeighIns(data){
  // Weigh-in deletions replay first for the same reason as deletedLogs in mergeLogs.
  if(Array.isArray(data.deletedBodyweights)) data.deletedBodyweights.forEach(function(t){ if(t&&t.person&&t.date) tombstoneBodyweight(t.person, t.date, +t.deletedAt||0); });
  if(Array.isArray(data.bodyweights)) data.bodyweights.forEach(function(b){ if(b&&b.person&&b.date&&!isNaN(parseFloat(b.kg))) mergeBodyweight(b); });
}
function mergeMachineSettings(data, tally){
  // Machine settings: written on the phones, per person per exercise, so neither
  // side is the authority - the newer edit of each entry wins.
  if(data.machineSettings && typeof data.machineSettings==="object"){
    if(!state.machineSettings) state.machineSettings={};
    Object.keys(data.machineSettings).forEach(function(pn){
      var theirs=data.machineSettings[pn]||{}, mine=state.machineSettings[pn]||(state.machineSettings[pn]={});
      Object.keys(theirs).forEach(function(n){
        var tv=theirs[n], mv=mine[n];
        if(tv && typeof tv==="object" && (!mv || (+tv.updatedAt||0)>(+mv.updatedAt||0))){ mine[n]=tv; tally.updated++; }
      });
    });
  }
}
function mergeProgression(data, tally){
  // Progression switches: set on the phones, per person, so the newer edit of each switch wins.
  if(data.progression && typeof data.progression==="object"){
    if(!state.progression) state.progression={};
    Object.keys(data.progression).forEach(function(pn){
      var theirs=data.progression[pn]||{}, mine=state.progression[pn]||(state.progression[pn]={});
      if(theirs.on && typeof theirs.on==="object" && (!mine.on || (+theirs.on.updatedAt||0)>(+mine.on.updatedAt||0))){ mine.on=theirs.on; tally.updated++; }
      Object.keys(theirs.ex||{}).forEach(function(n){
        var tv=theirs.ex[n], mv=(mine.ex||{})[n];
        if(tv && typeof tv==="object" && (!mv || (+tv.updatedAt||0)>(+mv.updatedAt||0))){ (mine.ex||(mine.ex={}))[n]=tv; tally.updated++; }
      });
    });
  }
}
function mergeNewestPerKey(field, data, tally){
  // Per person, then per key (a feature switch, a date), the newer edit wins.
  if(data[field] && typeof data[field]==="object"){
    if(!state[field]) state[field]={};
    Object.keys(data[field]).forEach(function(pn){
      var theirs=data[field][pn]||{}, mine=state[field][pn]||(state[field][pn]={});
      Object.keys(theirs).forEach(function(k){
        var tv=theirs[k], mv=mine[k];
        if(tv && typeof tv==="object" && (!mv || (+tv.updatedAt||0)>(+mv.updatedAt||0))){ mine[k]=tv; tally.updated++; }
      });
    });
  }
}
function mergeAdminPin(data, tally, firstSync){
  // The family PIN: one for everyone, so the newest edit wins. A phone that has never synced
  // with this store takes the store's PIN whatever the stamps say, so it cannot keep a PIN of
  // its own that nobody else knows.
  var theirs=data.adminPin, mine=state.adminPin;
  if(!theirs || typeof theirs!=="object") return;
  if(!mine || firstSync || (+theirs.updatedAt||0)>(+mine.updatedAt||0)){ state.adminPin=theirs; tally.updated++; }
}
function mergeCoachQuestions(data, tally){
  // Coach questions: the coach adds and closes them and the phones answer them, so neither
  // side is the authority - the newer edit of each question (by id) wins.
  if(data.coachQuestions && typeof data.coachQuestions==="object"){
    if(!state.coachQuestions) state.coachQuestions={};
    Object.keys(data.coachQuestions).forEach(function(pn){
      var theirs=data.coachQuestions[pn];
      if(!Array.isArray(theirs)) return;
      var mine=Array.isArray(state.coachQuestions[pn]) ? state.coachQuestions[pn] : (state.coachQuestions[pn]=[]);
      theirs.forEach(function(tq){
        if(!tq || !tq.id) return;
        var i=mine.findIndex(function(q){ return q && q.id===tq.id; });
        if(i<0){ mine.push(tq); tally.added++; }
        else if((+tq.updatedAt||0)>(+mine[i].updatedAt||0)){ mine[i]=tq; tally.updated++; }
      });
    });
  }
}
function mergeMeasurements(data, tally){
  // Measurements: one row per person+date, merged like bodyweights (newer updatedAt wins).
  if(Array.isArray(data.measurements)){
    if(!Array.isArray(state.measurements)) state.measurements=[];
    data.measurements.forEach(function(m){
      if(!m || !m.person || !m.date) return;
      var ex=state.measurements.find(function(x){ return x.person===m.person && x.date===m.date; });
      if(ex){ if(mergeRecord(ex, m)) tally.updated++; } else { state.measurements.push(m); tally.added++; }
    });
  }
}
function mergeNewestPerPerson(field, data, tally){
  // One object per person (food targets, body profile), so the newer edit per person wins.
  if(data[field] && typeof data[field]==="object"){
    if(!state[field]) state[field]={};
    Object.keys(data[field]).forEach(function(pn){
      var tv=data[field][pn], mv=state[field][pn];
      if(tv && typeof tv==="object" && (!mv || (+tv.updatedAt||0)>(+mv.updatedAt||0))){ state[field][pn]=tv; tally.updated++; }
    });
  }
}
// Union by id into state[key]. For a record both sides hold, advances(mine, theirs) says
// whether theirs is further along, and then adopt copies that decision across.
function mergeDecisions(key, incoming, advances, adopt){
  if(!Array.isArray(incoming)) return 0;
  if(!Array.isArray(state[key])) state[key]=[];
  const byId={};
  let updated=0;
  state[key].forEach(function(x){ if(x&&x.id!=null) byId[x.id]=x; });
  incoming.forEach(function(x){
    if(!x||x.id==null) return;
    const cur=byId[x.id];
    if(!cur){ state[key].push(x); byId[x.id]=x; }
    else if(advances(cur, x)){ adopt(cur, x); updated++; }
  });
  return updated;
}
// Improvement suggestions: union by id, and the further-along status wins from
// either side - so resolving one in the coach/dev chat clears it on every device on
// the next sync. (A plain union kept the local "open" copy and ignored the
// incoming "done", so resolved suggestions stayed pending in the app.)
//
// The ranking is what makes the coach-proposal gate work across two phones: an
// approval (proposed -> open) has to travel, and so does a decline, or the other
// phone would keep showing a decision that's already been made. "done" and
// "declined" are both terminal and neither can be undone by an older copy.
function mergeSuggestions(data, tally){
  tally.updated+=mergeDecisions("suggestions", data.suggestions,
    function(cur, s){ return sugRank(s.status) > sugRank(cur.status); },
    function(cur, s){
      cur.status=s.status;
      if(s.doneAt) cur.doneAt=s.doneAt;
      if(s.approvedAt) cur.approvedAt=s.approvedAt;
    });
}
// Program changes: union by id, and a decision beats an older "pending" from
// either side - the same ranking as suggestions and for the same reason. If one
// phone applies a change, the other must not still be offering the tick.
function mergeProgramChanges(data, tally){
  tally.updated+=mergeDecisions("programChanges", data.programChanges,
    function(cur, c){ return cur.status==="pending" && c.status!=="pending"; },
    function(cur, c){
      cur.status=c.status;
      if(c.appliedAt) cur.appliedAt=c.appliedAt;
      if(c.declinedAt) cur.declinedAt=c.declinedAt;
      if(c.withdrawnAt) cur.withdrawnAt=c.withdrawnAt;
      if(c.clashes) cur.clashes=c.clashes;
      if(c.by) cur.by=c.by;
    });
}
function mergeMeals(data, tally){
  // Meals deleted in the Home Hub, likewise before the meals themselves.
  if(Array.isArray(data.deletedMeals)) data.deletedMeals.forEach(function(t){ if(t&&t.id!=null) tombstoneMeal(t.id, +t.deletedAt||0); });
  // Meals: upsert by id, same as logs. Written by the Home Hub app (barcode /
  // camera capture) into the shared store; this app displays them. Unknown
  // fields are kept as-is so the hub can add some without a change here.
  // See Training-Data/docs/home-hub-link.md for the agreed shape.
  if(Array.isArray(data.meals)){
    if(!Array.isArray(state.meals)) state.meals=[];
    // Same conflict rule as logs - the hub is a second writer, so a wholesale
    // replace here would lose a locally edited meal exactly as it lost a note.
    const n=upsertById(state.meals, data.meals, function(m){ return m.id==null || mealIsDeleted(m); });
    tally.added+=n.added; tally.updated+=n.updated;
  }
}
// The programs in a payload as {programs, programIds}. A payload from before programs existed
// has one `program`, which belongs to the people it names.
function incomingPrograms(data){
  if(data.programs && typeof data.programs==="object") return {programs:data.programs, programIds:data.programIds||{}};
  if(!data.program || !data.program.sessions) return null;
  const members=(data.people||[]).filter(Boolean), w=wrapProgram(data.program, members), ids={}, programs={};
  members.forEach(function(pn){ ids[pn]={id:w.id, updatedAt:0}; });
  programs[w.id]=w;
  return {programs:programs, programIds:ids};
}
// Never swap a plan out from under a workout in progress: the log form indexes exercises by
// position, so a different list would rearrange sets already typed. The row stays in sb.held and
// is fetched again on every pull until the session is saved and the program is adopted.
function draftOnProgram(id){
  captureDraft();
  return Object.keys(formDrafts).some(function(dk){ return formDrafts[dk] && (state.programIds[dk.split("|")[0]]||{}).id===id; });
}
// Programs merge per id, newest `updatedAt` wins (saveProgram stamps every edit). Only a cloud
// sync adopts a newer program automatically, and a manual import has its own "adopt" tick box.
// A program nobody here holds yet is added; one nobody has stamped changes nothing.
function mergePrograms(data, adoptConfig, fromSync, tally){
  const inc=incomingPrograms(data);
  if(!inc || !(adoptConfig || fromSync)) return;
  Object.keys(inc.programs).forEach(function(id){
    const theirs=inc.programs[id], mine=state.programs[id];
    if(!theirs || !theirs.sessions) return;
    const newer = !mine || adoptConfig || (theirs.updatedAt||"")>(mine.updatedAt||"");
    if(!newer) return;
    if(mine && !adoptConfig && draftOnProgram(id)){ (tally.held||(tally.held=[])).push(id); return; }
    state.programs[id]=clone(theirs);
    tally.updated++;
  });
  Object.keys(inc.programIds).forEach(function(pn){
    const tv=inc.programIds[pn], mv=state.programIds[pn];
    if(!tv || !state.programs[tv.id]) return;
    if(!mv || !state.programs[mv.id] || (+tv.updatedAt||0)>(+mv.updatedAt||0)){ state.programIds[pn]=tv; tally.updated++; }
  });
}
function mergeConfig(data, adoptConfig, fromSync, tally){
  mergePrograms(data, adoptConfig, fromSync, tally);
  if(adoptConfig){
    if(Array.isArray(data.people)&&data.people.length) state.people=data.people.slice(0,2);
    if(Array.isArray(data.weights)) state.weights=data.weights.slice(0,2);
    if(Array.isArray(data.goals)) state.goals=data.goals.slice(0,2);
    curSession=sessionForDate(curDate)||progOf().order[0];
  } else if(Array.isArray(data.goals)){
    data.goals.forEach(function(g,i){ if(g && !((state.goals[i]||"").trim())) state.goals[i]=g; });
  }
}
// Merge an exported/synced payload into local state. Logs upsert by id and
// bodyweights by person+date (both idempotent). Config (program/people/
// weights/goals) is only replaced when adopting; otherwise empty goals are
// filled from the incoming copy so each person's goal propagates.
// fromSync: only a cloud sync adopts a newer shared program automatically. A
// manual file import must not - it has its own "adopt" tick box, and quietly
// overriding it would replace the program of whoever opened someone else's
// export just to merge a few sessions in.
function mergeInData(data, adoptConfig, fromSync){
  const tally={added:0, updated:0};
  mergeLogs(data, tally);
  mergeWeighIns(data);
  // Coaching is authored centrally (by the MCP coach), so incoming notes win per person.
  overwritePerPerson("coaching", data.coaching);
  // Same per-person overwrite as coaching: Garmin is the source of truth for zones.
  overwritePerPerson("hrZones", data.hrZones);
  overwritePerPerson("racePredictions", data.racePredictions);
  mergeMachineSettings(data, tally);
  mergeProgression(data, tally);
  mergeNewestPerKey("features", data, tally);
  mergeAdminPin(data, tally, fromSync && isFirstSync());
  mergeCoachQuestions(data, tally);
  mergeMeasurements(data, tally);
  mergeNewestPerPerson("nutritionTargets", data, tally);
  // Written by the Home Hub (Training-Data/docs/home-hub-link.md, calorie targets).
  mergeNewestPerPerson("bodyProfile", data, tally);
  mergeNewestPerKey("dayMarks", data, tally);
  // Limiters: authored centrally like coaching, so incoming wins per person.
  overwritePerPerson("limiters", data.limiters);
  // Coaching history is deliberately not merged in. An older build still pushing
  // its copy must not be able to put 367KB back into this phone and then back into
  // the store on the next push - that is how the deleted-logs bug worked. The
  // coach reads the history from its own file; nothing in the app needs it.
  mergeSuggestions(data, tally);
  mergeProgramChanges(data, tally);
  mergeMeals(data, tally);
  mergeConfig(data, adoptConfig, fromSync, tally);
  return tally;
}
// Epley estimated 1RM.
function epley(w, reps){ return (isNaN(w)||isNaN(reps)||reps<1) ? NaN : w*(1+reps/30); }
// Per-exercise current bests for a person: heaviest working set, the reps on
// it, its estimated 1RM, and when. Warm-up sets excluded.
function personRecords(person){
  const best={};
  state.logs.filter(l=>l.person===person).forEach(function(l){
    (l.entries||[]).forEach(function(e){
      if(!isLifting(e)) return;
      if(hasLevels(e) && e.rowLevels) return levelRecord(best, e, l.date);
      workRows(e).forEach(function(r){
        const w=setLoad(e, r[0], person, l.date), reps=parseInt(r[1],10);
        if(isNaN(w)) return;
        // `typed`/`bw` are kept so the Records table can show where a
        // bodyweight or assisted figure came from.
        if(!(e.name in best) || w>best[e.name].kg)
          best[e.name]={kg:w, reps:isNaN(reps)?null:reps, date:l.date,
            load:loadTypeOf(e, person), typed:parseFloat(r[0]), bw:bodyweightOn(person,l.date), pct:loadPctOf(e, person)};
      });
    });
  });
  return best;
}
// An entry logged at levels ranks by the hardest level, then added weight, then reps.
function levelRecord(best, e, date){
  const warm=e.warmup||[];
  e.rows.forEach(function(r, i){
    if(warm.indexOf(i)>=0) return;
    const L=Math.max(0, e.levels.indexOf(e.rowLevels[i])), kg=parseFloat(r[0])||0, reps=parseInt(r[1],10)||0;
    const b=best[e.name], rank=[L, kg, reps];
    const k=b && b.rank ? rank.findIndex(function(v, j){ return v!==b.rank[j]; }) : -1;
    if(!b || !b.rank || (k>=0 && rank[k]>b.rank[k])) best[e.name]={kg:kg, reps:reps||null, date:date, level:e.levels[L], rank:rank};
  });
}
function rowPlain(cols, r){
  cols=cols||[];
  const n=Math.max(cols.length, r.length), vals=[];
  for(let i=0;i<n;i++) vals.push(r[i]==null?"":String(r[i]).trim());
  if(isLifting({cols})) return vals[0]+(vals[1]!==""?" x "+vals[1]:"");
  if(isHoldCols(cols) && vals[1]!=="") return holdText(vals);
  if(/\(cm\)/i.test(cols[0]||"") && /rep/i.test(cols[1]||"") && vals[0]) return vals[0]+" cm"+(vals[1] ? " x "+vals[1] : "");
  const ne=vals.filter(v=>v!==""); return ne.length?ne.join(" / "):"-";
}
// Markdown coaching brief for one person: goals + bodyweight + PRs + recent
// sessions, with a coach preamble. Paste into Claude, or drop into Obsidian.
function coachBrief(person){
  const i=state.people.indexOf(person);
  const goal=((state.goals&&state.goals[i])||"").trim();
  const bw=bwFor(person), latest=bw.length?bw[bw.length-1]:null;
  const logs=state.logs.filter(l=>l.person===person)
    .sort((a,b)=> a.date<b.date?1:a.date>b.date?-1:(b.id-a.id));
  const prs=personRecords(person);
  let md="# Coaching brief - "+person+"\n\n";
  md+="> You are "+possessive(person)+" strength & conditioning coach. Review the training below "
    + "against the goals and give specific, actionable feedback and the next session's focus.\n\n";
  md+="## Goals\n"+(goal||"_none set_")+"\n\n";
  md+="## Bodyweight\n"+(latest?("Latest **"+latest.kg+" kg** ("+relTime(latest.date)+")"
    + (bw.length>1?"; "+bw.length+" entries logged":"")):"_none logged_")+"\n\n";
  const fdays=foodDays(person), ft=foodTarget(person), today=localDateStr();
  const week=[0,1,2,3,4,5,6].map(n=>fdays[shiftDate(today,-n)]).filter(Boolean);
  const favg=k=>Math.round(week.reduce((t,d)=>t+d[k],0)/week.length);
  const fest=week.reduce((t,d)=>t+d.meals.filter(m=>m.estimated).length,0);
  const fibreDays=week.filter(d=>d.fibre!=null);
  const marks=(state.dayMarks||{})[person]||{};
  const fdone=[0,1,2,3,4,5,6].filter(n=>(marks[shiftDate(today,-n)]||{}).done).length;
  if(featOn(person, "food")) md+="## Nutrition (last 7 days)\n"+(week.length
    ? "Logged "+week.length+" of 7 days ("+fdone+" marked done) · average **"+favg("kcal").toLocaleString()+" kcal**"+(ft.kcal?" (target "+ft.kcal.toLocaleString()+")":"")
      + " · **"+favg("protein")+" g protein**"+(ft.protein?" (target "+ft.protein+")":"")
      + (fibreDays.length?" · "+Math.round(fibreDays.reduce((t,d)=>t+d.fibre,0)/fibreDays.length)+" g fibre":"")
      + (fest?" · "+fest+" estimated meal"+(fest===1?"":"s"):"")
      + (ft.source==="hub" && ft.reason ? "\nTarget set by the Home Hub on "+ft.weekOf+": "+ft.reason : "")
    : "_none logged_")+"\n\n";
  const prNames=Object.keys(prs).sort();
  md+="## Current bests\n"+(prNames.length? prNames.map(n=>"- **"+n+"** - "+(prs[n].level ? levelText(prs[n].level, prs[n].kg, prs[n].reps) : prs[n].kg+" kg")+" ("+relTime(prs[n].date)+")").join("\n") : "_none yet_")+"\n\n";
  md+="## Recent sessions (latest "+Math.min(8,logs.length)+")\n";
  if(!logs.length) md+="_none logged_\n";
  logs.slice(0,8).forEach(function(l){
    const meta=[l.date]; if(l.difficulty) meta.push("difficulty "+l.difficulty+"/10");
    const vol=logVolume(l);
    if(vol) meta.push(vol.toLocaleString()+" kg"); if(l.durationSec) meta.push(fmtDuration(l.durationSec));
    md+="\n### "+l.sessionName+" - "+meta.join(" · ")+"\n";
    (l.entries||[]).forEach(function(e){ var wu=e.warmup||[];
      md+="- "+e.name+(e.pr?" 🥇":"")+": "+(e.rows||[]).map(function(r,ri){ var s=entryRowPlain(e,ri); return wu.indexOf(ri)>=0?s+" (warm-up)":s; }).join(", ")+"\n"; });
    if(l.feedback) md+="- _Note:_ "+l.feedback+"\n";
  });
  return md;
}
function downloadText(name, text, type){
  const url=URL.createObjectURL(new Blob([text],{type}));
  const a=document.createElement("a"); a.href=url; a.download=name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),2000);
}
function exportCoachBrief(){
  const person=state.people[state.activePerson];
  const md=coachBrief(person);
  const fname="coach-brief-"+person.replace(/\s+/g,"-")+"-"+todayStr()+".md";
  try{ downloadText(fname, md, "text/markdown"); }catch(e){}
  if(navigator.clipboard && navigator.clipboard.writeText){
    navigator.clipboard.writeText(md).then(()=>toast("Coach brief copied + saved"), ()=>toast("Coach brief saved"));
  } else toast("Coach brief saved");
}
function exportData(){
  const text=JSON.stringify(exportPayload(),null,2);
  const fname="training-data-"+todayStr()+".json";
  try{
    downloadText(fname, text, "application/json");
    state.lastExportAt=new Date().toISOString(); save();
    toast("Exported "+fname);
    return true;
  }catch(e){
    setDlg.close();
    document.getElementById("importText").value=text;
    importDlg.showModal();
    toast("Download blocked - copy this text to transfer");
    // Reported so a caller using the export as a safety net (resetProgram) can
    // stop rather than press on with no backup actually written to disk.
    return false;
  }
}
document.getElementById("updClose").onclick=()=>document.getElementById("updDlg").close();
document.getElementById("importCancel").onclick=()=>importDlg.close();
document.getElementById("importFile").onchange=e=>{
  const f=e.target.files[0]; if(!f) return;
  const r=new FileReader();
  r.onload=()=>{ document.getElementById("importText").value=r.result; renderImportMap(); };
  r.readAsText(f);
};
// Redrawn as the text arrives so the choice is on screen before Merge in is
// tapped, rather than the import silently deciding for you.
document.getElementById("importText").addEventListener("input", renderImportMap);
// ---- Import: whose data is this, and where should it land? --------------
// Data is keyed by person NAME everywhere, so a rename or a fresh account orphans
// everything that came before it. That is the whole reason this exists: it lets an
// export from an old account be merged onto a differently-named one, instead of the
// history being stranded under a name nobody uses any more.
function peopleInPayload(d){
  const names=[];
  const add=n=>{ if(n && names.indexOf(n)<0) names.push(n); };
  (d.logs||[]).forEach(l=>{ if(l) add(l.person); });
  (d.bodyweights||[]).forEach(b=>{ if(b) add(b.person); });
  (d.meals||[]).forEach(m=>{ if(m) add(m.person); });
  (d.measurements||[]).forEach(m=>{ if(m) add(m.person); });
  ["coaching","limiters","hrZones","racePredictions","machineSettings","progression","features","coachQuestions","nutritionTargets","bodyProfile","dayMarks","programIds"].forEach(k=>{
    if(d[k] && typeof d[k]==="object") Object.keys(d[k]).forEach(add);
  });
  (d.people||[]).forEach(add);
  return names;
}
function importPersonMap(){
  const map={};
  document.querySelectorAll("[data-pmap]").forEach(sel=>{ map[sel.dataset.pmap]=sel.value; });
  return map;
}
// Rewrite every place a person's name appears, so the merge that follows treats the
// imported records as belonging to the chosen account. "" means don't import them.
function remapPeople(d, map){
  const out=clone(d);
  const to=n=> (map && map[n]!==undefined) ? map[n] : n;
  const gone=n=> to(n)==="";
  ["logs","bodyweights","meals","measurements","deletedBodyweights"].forEach(k=>{
    if(!Array.isArray(out[k])) return;
    out[k]=out[k].filter(r=>r && !gone(r.person)).map(r=>{ if(r.person) r.person=to(r.person); return r; });
  });
  Object.keys(out.programs||{}).forEach(id=>{
    const pr=out.programs[id];
    pr.members=(pr.members||[]).filter(n=>!gone(n)).map(to);
  });
  ["coaching","limiters","hrZones","racePredictions","machineSettings","progression","features","coachQuestions","nutritionTargets","bodyProfile","dayMarks","programIds"].forEach(k=>{
    if(!out[k] || typeof out[k]!=="object") return;
    const o={};
    Object.keys(out[k]).forEach(n=>{ if(!gone(n)) o[to(n)]=out[k][n]; });
    out[k]=o;
  });
  // Per-person config travels by SLOT, not by name, so move each imported person's
  // goal/weight/colour into the slot their new account occupies here - otherwise a
  // goal would be filled in against the wrong person.
  // Colours are deliberately absent: they aren't in an export (see exportPayload)
  // and mergeInData never adopts them, so an import leaves each account looking
  // exactly as it did on this device.
  const np=["",""], ng=["",""], nw=["",""];
  (d.people||[]).forEach((n,i)=>{
    if(!n || gone(n)) return;
    const target=to(n);
    const slot=state.people.indexOf(target);
    const at = slot>=0 ? slot : i;
    np[at]=target;
    ng[at]=(d.goals||[])[i]||"";
    nw[at]=(d.weights||[])[i]||"";
  });
  out.people=np; out.goals=ng; out.weights=nw;
  return out;
}
function renderImportMap(){
  const box=document.getElementById("importMap"); if(!box) return;
  let d=null;
  try{ d=JSON.parse(document.getElementById("importText").value); }catch(e){}
  if(!d || !Array.isArray(d.logs)){ box.innerHTML=""; return; }
  const names=peopleInPayload(d);
  const locals=state.people.filter(n=>n);
  if(!names.length){ box.innerHTML=""; return; }
  const count=(d.logs||[]).length;
  box.innerHTML='<div class="hint" style="margin:12px 0 6px">'+count+' session'+(count===1?"":"s")
    + ' for '+names.length+(names.length===1?" person":" people")
    + '. Choose where each lands - <b>the names don\'t have to match</b>, which is how you move an '
    + 'old account\'s history onto a new or renamed one.</div>'
    + names.map(n=>'<label class="fld" style="margin-bottom:8px">'+esc(n)
        + '<select data-pmap="'+esc(n)+'">'
        + '<option value="'+esc(n)+'">Keep as &quot;'+esc(n)+'&quot;</option>'
        + locals.filter(x=>x!==n).map(x=>'<option value="'+esc(x)+'">Merge into '+esc(x)+'</option>').join("")
        + '<option value="">Don\'t import '+esc(n)+'</option>'
        + '</select></label>').join("");
}

document.getElementById("importConfirm").onclick=()=>{
  let data; try{ data=JSON.parse(document.getElementById("importText").value); }
  catch(e){ toast("Couldn't read that data"); return; }
  if(!data || !Array.isArray(data.logs)){ toast("No logs found in import"); return; }
  const map=importPersonMap();
  const renamed=Object.keys(map).filter(n=>map[n]!==n && map[n]!=="");
  const skipped=Object.keys(map).filter(n=>map[n]==="");
  data=remapPeople(data, map);
  if(!data.logs.length && skipped.length){ toast("Nothing left to import - every person was skipped"); return; }
  const res=mergeInData(data, document.getElementById("importAdopt").checked);
  save(); importDlg.close(); setDlg.close(); renderPeople(); renderView();
  toast(res.added+" added, "+res.updated+" updated"
    + (renamed.length? " ("+renamed.map(n=>n+" → "+map[n]).join(", ")+")" : "")
    + (skipped.length? ", "+skipped.join(" & ")+" skipped" : ""));
};
document.getElementById("exportBtn").onclick=()=>exportData();
document.getElementById("importBtn").onclick=()=>{ setDlg.close(); importDlg.showModal(); };
document.getElementById("coachBriefBtn").onclick=()=>exportCoachBrief();

// ---- Share a session (routine only - no personal numbers) ----
// Travels as plain text through the phone's native share sheet, since there's
// no backend connecting separate installs. Recipient pastes it back in via
// Import shared session, which decodes and adds it as a new program session.
function slugify(s){ return String(s).toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/(^-+|-+$)/g,"") || "session"; }
function sessionShareCode(sessionKey){
  const s=editProg().sessions[sessionKey];
  // Warm-up/cool-down notes are part of the plan, not personal numbers, so they
  // travel with a shared session.
  const payload={type:"tt-session", v:1, name:s.name, day:s.day||"", days:daysOf(s), exercises:clone(s.exercises)};
  if(s.garminNote) payload.garminNote=s.garminNote;
  if(s.setupNote) payload.setupNote=s.setupNote;
  if(s.recordingNote) payload.recordingNote=s.recordingNote;
  if(s.warmupNote) payload.warmupNote=s.warmupNote;
  if(s.cooldownNote) payload.cooldownNote=s.cooldownNote;
  return b64encode(JSON.stringify(payload));
}
function shareSession(sessionKey){
  const s=editProg().sessions[sessionKey];
  const text="🏋️ "+s.name+" workout - paste this into Training Tracker → Program → Import shared session:\n\n"+sessionShareCode(sessionKey);
  if(navigator.share){
    navigator.share({text}).catch(()=>{}); // user cancelling the share sheet isn't an error
  } else if(navigator.clipboard && navigator.clipboard.writeText){
    navigator.clipboard.writeText(text).then(()=>toast("Share code copied - paste it to them"), ()=>toast("Couldn't copy"));
  } else toast("Sharing isn't supported in this browser");
}
const importSessionDlg=document.getElementById("importSessionDlg");
document.getElementById("importSessionCancel").onclick=()=>importSessionDlg.close();
document.getElementById("importSessionConfirm").onclick=()=>{
  // The pasted text may be the whole shared message (friendly intro line +
  // code), not just the code itself - the code is always the last token.
  const raw=document.getElementById("importSessionText").value.trim();
  const tokens=raw.split(/\s+/).filter(Boolean);
  const candidate=tokens.length?tokens[tokens.length-1]:raw;
  let payload;
  try{ payload=JSON.parse(b64decode(candidate)); }
  catch(e){ toast("Couldn't read that code"); return; }
  if(!payload || payload.type!=="tt-session" || !Array.isArray(payload.exercises)){ toast("Not a valid shared session"); return; }
  let key=slugify(payload.name), n=2;
  while(editProg().sessions[key]){ key=slugify(payload.name)+"-"+n; n++; }
  editProg().sessions[key]={name:payload.name||"Shared session", exercises:payload.exercises};
  setSessionDays(editProg().sessions[key], Array.isArray(payload.days) ? payload.days : [payload.day]);
  if(payload.garminNote) editProg().sessions[key].garminNote=String(payload.garminNote);
  if(payload.setupNote) editProg().sessions[key].setupNote=String(payload.setupNote);
  if(payload.recordingNote) editProg().sessions[key].recordingNote=String(payload.recordingNote);
  if(payload.warmupNote) editProg().sessions[key].warmupNote=String(payload.warmupNote);
  if(payload.cooldownNote) editProg().sessions[key].cooldownNote=String(payload.cooldownNote);
  editProg().order.push(key);
  saveEdit(); document.getElementById("importSessionText").value=""; importSessionDlg.close(); renderEdit();
  toast("Added "+(payload.name||"session"));
};
// Everyone on this device whose program is not the one being edited, to copy a session to.
function copyTargets(prog){
  return state.people.filter(n=>n && progOf(n).id!==prog.id);
}
// "Later" just closes it - the change stays pending in the Program tab, and
// pcVisit stops it reopening until the session is opened again.
document.getElementById("pcDlgLater").onclick=()=>document.getElementById("pcDlg").close();
document.getElementById("editLogCancel").onclick=closeEditLog;
document.getElementById("editLogDlg").addEventListener("cancel", e=>{ e.preventDefault(); closeEditLog(); });
document.getElementById("editLogKeep").onclick=()=>showDiscardAsk(false);
document.getElementById("editLogDiscardYes").onclick=()=>document.getElementById("editLogDlg").close();
document.getElementById("editLogSave").onclick=saveEditDialog;

// ---- Cloud sync (GitHub Contents API) ----
function loadSync(){ try{ return JSON.parse(localStorage.getItem(SYNC_KEY))||{}; }catch(e){ return {}; } }
function saveSyncCfg(s){ localStorage.setItem(SYNC_KEY, JSON.stringify(s)); }
function ghHeaders(token){ return {"Authorization":"Bearer "+token, "Accept":"application/vnd.github+json", "X-GitHub-Api-Version":"2022-11-28"}; }
function b64encode(str){ return btoa(unescape(encodeURIComponent(str))); }
function b64decode(str){ return decodeURIComponent(escape(atob(String(str).replace(/\s/g,"")))); }
function ghUrl(cfg){ return "https://api.github.com/repos/"+cfg.repo+"/contents/"+cfg.path; }
function ghGetFile(cfg){
  return fetch(ghUrl(cfg), {headers:ghHeaders(cfg.token)}).then(function(r){
    if(r.status===404) return {exists:false};
    if(!r.ok) throw new Error("read "+r.status);
    return r.json().then(function(j){ return {exists:true, sha:j.sha, json:JSON.parse(b64decode(j.content))}; });
  });
}
function ghPutFile(cfg, payloadStr, sha){
  const body={message:"Sync training data "+new Date().toISOString(), content:b64encode(payloadStr)};
  if(sha) body.sha=sha;
  return fetch(ghUrl(cfg), {method:"PUT", headers:ghHeaders(cfg.token), body:JSON.stringify(body)}).then(function(r){
    if(!r.ok) return r.text().then(function(t){ throw new Error("write "+r.status); });
    return r.json();
  });
}
// The status line drives the dot beside it (design v3): green when synced or
// set up, red when the last attempt failed, pulsing while it runs, grey when
// sync isn't configured. Read off the message so no caller has to pass it.
function paintStatus(textId, dotId, msg){
  const el=document.getElementById(textId); if(el) el.textContent=msg;
  const dot=document.getElementById(dotId); if(!dot) return;
  dot.dataset.s = /fail|^(Could not|Project URL|Publishable key|Family email|Password|Setup code|Pairing code)/i.test(msg) ? "bad" : /^(Syncing|Signing in|Uploading|Checking)/.test(msg) ? "busy"
    : /^(Synced|Configured|Saved\. Ready|Connected)/.test(msg) ? "ok" : "off";
}
function setSyncStatus(msg){ paintStatus("ghStatus", "ghDot", msg); }
// Pull remote -> merge (logs+bodyweights union) -> push merged local back.
// quiet=true for automatic syncs (on save / on open): no toasts, best-effort.
function syncNow(quiet){
  if(sbOn()) return sbSyncNow(quiet);
  const cfg=loadSync();
  if(!cfg.repo || !cfg.token){ if(!quiet) toast("Add your GitHub repo + token first"); return Promise.resolve(); }
  cfg.path=cfg.path||"data.json";
  setSyncStatus("Syncing…");
  return ghGetFile(cfg).then(function(remote){
    let merged={added:0,updated:0};
    if(remote.exists && remote.json){ merged=mergeInData(remote.json, false, true); save(); } // keep pulled data even if the push fails
    // Push our state over the remote rather than replacing the file outright, so
    // top-level keys this version doesn't know about survive. Without this, a phone
    // running an older build silently deletes any field added since (hrZones, and
    // whatever the Home Hub writes later) just by syncing.
    const payload=Object.assign({}, (remote.exists&&remote.json)||{}, exportPayload());
    return ghPutFile(cfg, JSON.stringify(payload,null,2), remote.exists?remote.sha:null)
      .then(function(res){
        cfg.sha=res&&res.content&&res.content.sha; saveSyncCfg(cfg);
        // A sync can land mid-workout (adding a suggestion, saving machine
        // settings and the on-open pull all trigger one), and the re-render
        // below rebuilds the log form - capture what's typed first or it's gone.
        captureDraft();
        save(); renderPeople(); renderView();
        setSyncStatus("Synced "+new Date().toLocaleTimeString()+" · +"+merged.added+" new, "+merged.updated+" updated");
        if(!quiet) toast("Synced"); else if(merged.added||merged.updated) toast("Synced · "+(merged.added+merged.updated)+" update"+(merged.added+merged.updated===1?"":"s")+" pulled");
      });
  }).catch(function(e){
    const m=String(e.message||e);
    setSyncStatus("Sync failed ("+(m.indexOf("401")>=0||m.indexOf("403")>=0?"check token/repo access":m)+")");
    if(!quiet) toast("Sync failed"); // stay quiet on auto-sync (e.g. offline) - it retries next time
  });
}
// Best-effort background sync - only if configured. Used after save and on open.
function autoSync(){
  if(sbOn()){ sbSyncSoon(); return; }
  const c=loadSync(); if(c.repo && c.token) syncNow(true);
}

// ==== Family storage (Supabase) ====
// Every synced thing is one row of the `records` table: {kind, key, person, body, updated_at,
// deleted_at}. toRecords / fromRecords are the same mapping as mcp-coach/tt_records.py
// (docs/supabase-setup.md, Part 3), and scratchpad/review/sync-cases.js fails when they differ.
const REC_PERSON_FIELDS=["coaching","hrZones","machineSettings","progression","features","nutritionTargets","limiters","wellness","racePredictions","bodyProfile","dayMarks"];
const REC_STUB_KINDS=["log","bodyweight","meal"];
const REC_STAMPS={suggestion:["updatedAt","doneAt","approvedAt","declinedAt"], program_change:["updatedAt","at","appliedAt","declinedAt","withdrawnAt"]};
const recIsObj=v=>!!v && typeof v==="object" && !Array.isArray(v);
// A time as ms since 1970: a number, or an ISO date or datetime string (UTC when it has no zone). 0 when it is neither.
function recMs(v){
  if(typeof v==="number") return isFinite(v) ? Math.trunc(v) : 0;
  const m=typeof v==="string" && /^(\d{4}-\d\d-\d\d)(?:[T ](\d\d)(?::(\d\d)(?::(\d\d))?)?)?(?:\.(\d+))?(Z|[+-]\d\d(?::?\d\d)?)?$/.exec(v);
  if(!m) return 0;
  const zone=(m[6]||"Z").replace(/^([+-]\d\d)(\d\d)$/,"$1:$2").replace(/^([+-]\d\d)$/,"$1:00");
  const secs=Date.parse(m[1]+"T"+(m[2]||"00")+":"+(m[3]||"00")+":"+(m[4]||"00")+zone);
  if(isNaN(secs)) return 0;
  // The same float steps as Python's datetime.timestamp() * 1000, so both sides land on the same ms.
  return Math.trunc(((secs*1000+(+((m[5]||"")+"000000").slice(0,6)))/1e6)*1000);
}
function recStamp(item, kind){
  return Math.max.apply(null, (REC_STAMPS[kind]||["updatedAt"]).map(f=>recMs(item[f])).concat([0]));
}
// The newest `updatedAt` or `updated` anywhere near the top of a per-person object.
function recDeepStamp(v, depth){
  if(depth===undefined) depth=3;
  if(depth<0 || !v || typeof v!=="object") return 0;
  let best=0;
  Object.keys(v).forEach(k=>{ best=Math.max(best, (k==="updatedAt"||k==="updated") ? recMs(v[k]) : recDeepStamp(v[k], depth-1)); });
  return best;
}
function recNatural(a, b){
  const na=/^-?\d+$/.test(a.key), nb=/^-?\d+$/.test(b.key);
  if(a.kind!==b.kind) return a.kind<b.kind ? -1 : 1;
  if(na!==nb) return na ? -1 : 1;
  if(na) return +a.key - +b.key;
  return a.key<b.key ? -1 : a.key>b.key ? 1 : 0;
}
// The programs of a payload as ({id: program}, {person: {id, updatedAt}}). An old payload has one
// `program`, which is wrapped as shared by the people it names, as migratePrograms does.
function recPrograms(data){
  const named=(data.people||[]).filter(Boolean), programs={}, ids={};
  Object.keys(data.programs||{}).forEach(i=>{ if(recIsObj(data.programs[i])) programs[i]=data.programs[i]; });
  Object.keys(data.programIds||{}).forEach(n=>{ if(recIsObj(data.programIds[n])) ids[n]=data.programIds[n]; });
  const old=data.program;
  if(!Object.keys(programs).length && recIsObj(old) && old.sessions && Object.keys(old.sessions).length){
    const w=wrapProgram(old, named);
    programs[w.id]=w;
  }
  named.forEach(n=>{
    if((ids[n]||{}).id in programs) return;
    delete ids[n];
    const found=Object.keys(programs).find(i=>(programs[i].members||[]).indexOf(n)>=0);
    if(found) ids[n]={id:found, updatedAt:0};
  });
  return {programs:programs, ids:ids};
}
// Rows for everything in a data.json-shaped payload (the state has the same shape). `prev` is
// {"kind|key": {body, deleted_at}} of what an earlier sync saw: it keeps a person's slot and the
// time an earlier delete happened.
function toRecords(data, now, prev){
  now=now||Date.now(); prev=prev||{};
  const rows={};
  const put=(kind, key, person, body, at)=>{ rows[kind+"|"+key]={kind:kind, key:String(key), person:person, body:body, updated_at:at, deleted_at:null}; };
  const tomb=(kind, key, person, stub, deletedAt)=>{
    const at=Math.trunc(+deletedAt||0) || (prev[kind+"|"+key]||{}).deleted_at || now;
    if(!rows[kind+"|"+key]) put(kind, key, person, stub, 0);
    rows[kind+"|"+key].deleted_at=at;
  };
  const owner=x=>x.person==null ? null : x.person;
  const weights=data.weights||[], goals=data.goals||[], pg=recPrograms(data);
  (data.people||[]).forEach((name, slot)=>{
    if(!name) return;
    const body=Object.assign({}, (prev["person|"+name]||{}).body);
    if(!Number.isInteger(body.slot)) body.slot=slot;
    [["weight",weights],["goal",goals]].forEach(f=>{
      if(slot<f[1].length && f[1][slot]!=="" && f[1][slot]!=null) body[f[0]]=f[1][slot]; else delete body[f[0]];
    });
    const ref=pg.ids[name];
    if(ref){ body.programId=ref.id; body.programIdAt=ref.updatedAt||0; } else { delete body.programId; delete body.programIdAt; }
    put("person", name, name, body, 0);
  });
  REC_PERSON_FIELDS.forEach(field=>{
    const all=data[field]||{};
    Object.keys(all).forEach(p=>put("person_data:"+field, p, p, recIsObj(all[p]) ? all[p] : {_v:all[p]}, recDeepStamp(all[p])));
  });
  Object.keys(pg.programs).forEach(id=>put("program", id, null, pg.programs[id], recMs(pg.programs[id].updatedAt)));
  const dayKey=x=>x.person && x.date ? x.person+":"+x.date : null;
  [["logs","log",x=>x.id], ["bodyweights","bodyweight",dayKey], ["measurements","measurement",dayKey], ["meals","meal",x=>x.id],
   ["suggestions","suggestion",x=>x.id], ["programChanges","program_change",x=>x.id]].forEach(l=>{
    (data[l[0]]||[]).forEach(item=>{
      const key=recIsObj(item) ? l[2](item) : null;
      if(key!=null) put(l[1], key, owner(item), item, recStamp(item, l[1]));
    });
  });
  const questions=data.coachQuestions||{};
  Object.keys(questions).forEach(p=>(Array.isArray(questions[p]) ? questions[p] : []).forEach(q=>{
    if(recIsObj(q) && q.id!=null) put("coach_question", p+":"+q.id, p, q, recStamp(q, "coach_question"));
  }));
  if(recIsObj(data.adminPin)) put("family", "adminPin", null, data.adminPin, recMs(data.adminPin.updatedAt));
  (data.deletedLogs||[]).forEach(id=>tomb("log", id, null, {id:id}, 0));
  (data.deletedBodyweights||[]).forEach(t=>{ if(recIsObj(t) && t.person && t.date) tomb("bodyweight", t.person+":"+t.date, t.person, {person:t.person, date:t.date}, t.deletedAt); });
  (data.deletedMeals||[]).forEach(t=>{ if(recIsObj(t) && t.id!=null) tomb("meal", t.id, null, {id:t.id}, t.deletedAt); });
  return Object.keys(rows).map(k=>rows[k]).sort(recNatural);
}
// A deleted record whose last edit is newer than the delete (it was added back) is alive.
function recAlive(row){ return row.deleted_at==null || (row.updated_at||0)>row.deleted_at; }
// A data.json-shaped payload from rows. The people sit in their slots, and the program the first person trains is `program`.
function fromRecords(rows){
  const data={version:1, people:["",""], weights:["",""], goals:["",""], suggestions:[], programChanges:[], meals:[], measurements:[],
    bodyweights:[], logs:[], deletedLogs:[], deletedBodyweights:[], deletedMeals:[], coachQuestions:{}, programs:{}, programIds:{},
    program:{order:[], sessions:{}}};
  REC_PERSON_FIELDS.forEach(f=>{ data[f]={}; });
  const persons=[], lists={bodyweight:"bodyweights", measurement:"measurements", meal:"meals", suggestion:"suggestions", program_change:"programChanges"};
  clone(rows).sort(recNatural).forEach(row=>{
    const kind=row.kind, body=row.body||{}, person=row.person||body.person;
    if(row.deleted_at!=null && REC_STUB_KINDS.indexOf(kind)>=0){
      if(kind==="log") data.deletedLogs.push("id" in body ? body.id : row.key);
      else if(kind==="bodyweight") data.deletedBodyweights.push({person:person, date:body.date, deletedAt:row.deleted_at});
      else data.deletedMeals.push({id:"id" in body ? body.id : row.key, deletedAt:row.deleted_at});
    }
    if(!recAlive(row)) return;
    if(kind==="log") data.logs.push(body);
    else if(lists[kind]) data[lists[kind]].push(body);
    else if(kind==="coach_question") (data.coachQuestions[person||row.key.split(":")[0]]||(data.coachQuestions[person||row.key.split(":")[0]]=[])).push(body);
    else if(kind==="person") persons.push(row);
    else if(kind==="program") data.programs[row.key]=body;
    else if(kind==="family" && row.key==="adminPin") data.adminPin=body;
    else if(kind.indexOf("person_data:")===0 && REC_PERSON_FIELDS.indexOf(kind.slice(12))>=0)
      data[kind.slice(12)][person||row.key]=Object.keys(body).length===1 && "_v" in body ? body._v : body;
  });
  const slotOf=r=>Number.isInteger(r.body.slot) ? r.body.slot : 99;
  persons.sort((a,b)=>slotOf(a)-slotOf(b) || (a.key<b.key ? -1 : a.key>b.key ? 1 : 0));
  persons.forEach(r=>{
    let slot=r.body.slot;
    if(!(Number.isInteger(slot) && slot>=0 && slot<data.people.length && !data.people[slot])){
      data.people.push(""); data.weights.push(""); data.goals.push("");
      slot=data.people.length-1;
    }
    data.people[slot]=r.key; data.weights[slot]=r.body.weight==null ? "" : r.body.weight; data.goals[slot]=r.body.goal==null ? "" : r.body.goal;
  });
  persons.forEach(r=>{
    if(r.body.programId in data.programs) data.programIds[r.key]={id:r.body.programId, updatedAt:r.body.programIdAt||0};
  });
  const first=persons.map(r=>(data.programIds[r.key]||{}).id).find(Boolean);
  if(Object.keys(data.programs).length) data.program=data.programs[first||Object.keys(data.programs).sort()[0]];
  return data;
}
// A sorted-key JSON text, so two bodies that hold the same things give the same text.
function recCanon(v){
  if(Array.isArray(v)) return "["+v.map(recCanon).join(",")+"]";
  if(v && typeof v==="object") return "{"+Object.keys(v).sort().filter(k=>v[k]!==undefined).map(k=>JSON.stringify(k)+":"+recCanon(v[k])).join(",")+"}";
  return JSON.stringify(v===undefined ? null : v);
}
function recHash(text){
  let h1=0xdeadbeef, h2=0x41c6ce57;
  for(let i=0;i<text.length;i++){ const c=text.charCodeAt(i); h1=Math.imul(h1^c, 2654435761); h2=Math.imul(h2^c, 1597334677); }
  h1=Math.imul(h1^(h1>>>16), 2246822507)^Math.imul(h2^(h2>>>13), 3266489909);
  h2=Math.imul(h2^(h2>>>16), 2246822507)^Math.imul(h1^(h1>>>13), 3266489909);
  return (4294967296*(2097151&h2)+(h1>>>0)).toString(36);
}
// What a row holds, for telling whether it changed. A program's version is the server's to count.
function rowHash(row){
  const body=row.kind==="program" ? Object.assign({}, row.body, {version:undefined}) : row.body;
  return recHash(recCanon([row.person, body, row.updated_at, row.deleted_at]));
}
// The connection to the family's storage. Kept on this phone only: the project address, the
// publishable key and the family email. The password is never kept (supabase-js keeps the session).
// mode is "github" (the default) or "supabase".
const SB_KEY=KEY+"_sb";
const SB_LIB_URL="https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.117.3/dist/umd/supabase.js";
const SB_LIB_SRI="sha384-BWcjm9OdFth9TbhCxZPdm+gAOUMAzQy9nmTs12ioXdCcbVnJaPMn+fMUoQCLt60R";
function sbBlank(){ return {url:"", key:"", email:"", mode:"github", cursor:null, dcursor:null, h:{}, d:{}, ps:{}, pv:{}, held:{}, fixed:false, device:"d-"+Math.random().toString(36).slice(2, 8)}; }
function sbRead(){ try{ return Object.assign(sbBlank(), JSON.parse(localStorage.getItem(SB_KEY))||{}); }catch(e){ return sbBlank(); } }
let sb=sbRead();
let sbClient=null, sbLibPromise=null;
function sbSave(){ try{ localStorage.setItem(SB_KEY, JSON.stringify(sb)); }catch(e){} }
function sbOn(){ return sb.mode==="supabase"; }
// The status shows at the top of Family storage and again under the Connect button, which is what the
// person is looking at while the connection fields are open.
function setFsStatus(msg){
  paintStatus("fsStatus", "fsDot", msg); paintStatus("fsConnectMsg", "fsConnectDot", msg);
  const note=fsField("fsConnectNote"), dot=fsField("fsConnectDot"); if(!note) return;
  note.hidden=!msg || !dot || dot.dataset.s==="off";
  if(!note.hidden && note.scrollIntoView) note.scrollIntoView({block:"nearest", behavior:"smooth"});
}
const SB_TIMEOUT_MS=15000;
const SB_LIB_ERROR="Could not reach the storage library - check the connection and try again";
const SB_REACH_ERROR="Could not reach the family storage - check the connection and try again";
function sbWithin(promise, message){
  let timer;
  return Promise.race([promise, new Promise((res, rej)=>{ timer=setTimeout(()=>rej(new Error(message)), SB_TIMEOUT_MS); })]).finally(()=>clearTimeout(timer));
}
// A library script is fetched only when a feature needs it. `ready` returns the library once the script has defined it.
function loadLib(url, sri, ready, failMsg, startMsg){
  return new Promise(function(res, rej){
    const s=document.createElement("script");
    const fail=msg=>{ clearTimeout(timer); if(s.parentNode) s.parentNode.removeChild(s); rej(new Error(msg)); };
    const timer=setTimeout(()=>fail(failMsg), SB_TIMEOUT_MS);
    s.src=url; s.integrity=sri; s.crossOrigin="anonymous";
    s.onload=()=>{ clearTimeout(timer); ready() ? res(ready()) : fail(startMsg); };
    s.onerror=()=>fail(failMsg);
    document.head.appendChild(s);
  });
}
// supabase-js is fetched only once a connection exists, never for a phone on GitHub storage.
function sbLoadLib(){
  if(window.supabase && window.supabase.createClient) return Promise.resolve(window.supabase);
  return sbLibPromise || (sbLibPromise=loadLib(SB_LIB_URL, SB_LIB_SRI, ()=>window.supabase && window.supabase.createClient && window.supabase, SB_LIB_ERROR, "Could not start the storage library")
    .catch(e=>{ sbLibPromise=null; throw e; }));
}
function sbEnsureClient(){
  return sbClient ? Promise.resolve(sbClient) : sbLoadLib().then(lib=>sbClient=lib.createClient(sb.url, sb.key, {auth:{persistSession:true, autoRefreshToken:true, detectSessionInUrl:false}}));
}
// The project address and key saved on this phone win over the defaults in js/family.js.
function sbProject(){ return {url:sb.url||FAMILY_PROJECT.url, key:sb.key||FAMILY_PROJECT.key}; }
function fsField(id){ return document.getElementById(id); }
function renderFamilyStorage(){
  if(!fsField("fsUrl")) return;
  const project=sbProject();
  fsField("fsUrl").value=project.url; fsField("fsKey").value=project.key; fsField("fsEmail").value=sb.email; fsField("fsPass").value="";
  fsField("fsDisconnect").hidden=!(sbOn() || sb.url);
  fsField("fsConnect").hidden=sbOn() && !sbSignInNeeded;
  fsField("fsConnect").textContent=sbOn() ? "Sign in again" : "Connect";
  fsField("fsSyncBtn").hidden=!sbOn();
  fsField("fsShowSetup").hidden=!sbOn();
  fsField("fsCfg").open=!sbOn() || sbSignInNeeded;
  if(!sbOn()) setFsStatus(sb.url ? "Not connected. Press Connect." : "Not connected.");
  else if(!/^(Synced|Syncing|Sync failed|Offline)/.test(fsField("fsStatus").textContent)) setFsStatus("Connected as "+sb.email);
}
// Signs in with the family email and password. The password goes straight to supabase-js.
function sbProjectProblem(url, key){
  if(!/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(url)) return "Project URL must look like https://<name>.supabase.co, with no path after .co.";
  if(!key || /\s/.test(key)) return "Publishable key is empty or has a space in it. Paste the whole key.";
  return "";
}
function sbFormProblem(url, key, email, pass){
  const project=sbProjectProblem(url, key);
  if(project) return project;
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return "Family email must look like name@example.com.";
  if(!pass) return "Password is empty. Type the family password.";
  return "";
}
function sbConnect(given){
  const btn=fsField("fsConnect"), label=btn.textContent;
  sb.url=fsField("fsUrl").value.trim().replace(/\/+$/, ""); sb.key=fsField("fsKey").value.trim(); sb.email=fsField("fsEmail").value.trim();
  const pass=given==null ? fsField("fsPass").value : given, problem=sbFormProblem(sb.url, sb.key, sb.email, pass);
  if(problem){ setFsStatus(problem); return Promise.resolve(); }
  btn.disabled=true; btn.textContent="Signing in...";
  sbSave(); setFsStatus("Signing in...");
  return sbEnsureClient()
    .then(c=>sbWithin(c.auth.signInWithPassword({email:sb.email, password:pass}), SB_REACH_ERROR))
    .then(function(r){
      fsField("fsPass").value="";
      if(r.error) throw r.error;
      sbSignInNeeded=false;
      return sbOn() ? sbStart() : sbMigrate().then(ok=>ok && sbStart());
    })
    .catch(function(e){
      const msg=String((e && e.message) || e);
      fsField("fsPass").value="";
      setFsStatus(/^Could not/.test(msg) ? msg : /failed to fetch|network/i.test(msg) ? SB_REACH_ERROR : "Sign-in failed ("+msg+")");
    })
    .then(function(){ btn.disabled=false; btn.textContent=label; });
}
// Back to GitHub sync. The project address and key stay, so Connect only needs the password again.
function sbDisconnect(){
  const was=sbClient;
  sbStop(); sbSignInNeeded=false;
  sb=Object.assign(sbBlank(), {url:sb.url, key:sb.key, email:sb.email, device:sb.device});
  sbSave();
  const out=was ? was.auth.signOut().catch(()=>{}) : Promise.resolve();
  renderFamilyStorage(); setFsStatus("Disconnected. This phone uses GitHub sync again.");
  return out;
}
// ---- Setup code: connects another family phone by scan or paste ----
// The code is a link to this app with the connection details after a #, which stays on the phones and never
// reaches the web server. The family password is typed each time the code is shown and is never kept.
const SETUP_VERSION=1, SETUP_SHOW_MS=60000, SETUP_QUIET=4, SETUP_PIXELS=300;
const QR_LIB_URL="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js";
const QR_LIB_SRI="sha512-CNgIRecGo7nphbeZ04Sc13ka07paqdeTu0WR1IM4kNcpmBAUSHSQX0FslNhTDadL4O5SAGapGt4FodqL8My0mA==";
const QR_LIB_ERROR="Could not load the QR library - use the text code instead";
let qrLibPromise=null, setupTimer=null, setupGen=0, setupBusy=false;
// ---- Pairing code: a short code typed on the new phone instead of a scan ----
// The connected phone encrypts the family email and password with the code (PBKDF2 into AES-GCM) and stores only that
// for 10 minutes. The new phone sends a hash of the code, receives the encrypted row once, and decrypts it itself.
const PAIR_ALPHABET="23456789ABCDEFGHJKMNPQRSTUVWXYZ", PAIR_LENGTH=6, PAIR_ITERATIONS=250000, PAIR_TTL_MS=600000, PAIR_PREFIX="tt-pair-v1:";
let pairLive=null, pairTimer=null, pairGen=0;
const pairText=s=>new TextEncoder().encode(s);
const pairBase64=bytes=>btoa(String.fromCharCode.apply(null, bytes));
const pairBytes=text=>Uint8Array.from(atob(text), c=>c.charCodeAt(0));
const pairRandom=n=>crypto.getRandomValues(new Uint8Array(n));
// Bytes past the last whole multiple of the alphabet are skipped, so every character is equally likely.
function pairNew(){
  const limit=256-256%PAIR_ALPHABET.length;
  let code="";
  while(code.length<PAIR_LENGTH) pairRandom(PAIR_LENGTH).forEach(b=>{ if(code.length<PAIR_LENGTH && b<limit) code+=PAIR_ALPHABET[b%PAIR_ALPHABET.length]; });
  return code;
}
const pairShown=code=>code.slice(0, 3)+"-"+code.slice(3);
const pairNormalise=text=>String(text).toUpperCase().replace(/[\s-]/g, "");
const pairValid=code=>code.length===PAIR_LENGTH && code.split("").every(c=>PAIR_ALPHABET.indexOf(c)>=0);
function pairHash(code){
  return crypto.subtle.digest("SHA-256", pairText(PAIR_PREFIX+code)).then(buf=>Array.from(new Uint8Array(buf), b=>b.toString(16).padStart(2, "0")).join(""));
}
function pairKey(code, salt){
  return crypto.subtle.importKey("raw", pairText(code), "PBKDF2", false, ["deriveKey"])
    .then(base=>crypto.subtle.deriveKey({name:"PBKDF2", salt, iterations:PAIR_ITERATIONS, hash:"SHA-256"}, base, {name:"AES-GCM", length:256}, false, ["encrypt", "decrypt"]));
}
function pairSeal(code, email, password){
  const salt=pairRandom(16), iv=pairRandom(12);
  return pairKey(code, salt)
    .then(key=>crypto.subtle.encrypt({name:"AES-GCM", iv}, key, pairText(JSON.stringify({email, password}))))
    .then(sealed=>pairHash(code).then(code_hash=>({code_hash, salt:pairBase64(salt), iv:pairBase64(iv), ciphertext:pairBase64(new Uint8Array(sealed))})));
}
function pairOpen(code, row){
  return pairKey(code, pairBytes(row.salt))
    .then(key=>crypto.subtle.decrypt({name:"AES-GCM", iv:pairBytes(row.iv)}, key, pairBytes(row.ciphertext)))
    .then(plain=>JSON.parse(new TextDecoder().decode(plain)))
    .catch(()=>{ throw new Error("The pairing code could not be read. Make a new one on the connected phone."); });
}
// The schema has not been run again, so the pairing table or its functions are missing.
function pairMissing(e){ return /does not exist|schema cache|could not find/i.test(String((e && e.message) || e)) || /^(42P01|PGRST20[25])$/.test((e && e.code) || ""); }
function pairMsg(msg, bad){ const el=fsField("pairMsg"); el.textContent=msg||""; el.className=bad ? "hint pin-err" : "hint"; el.hidden=!msg; }
function pairStop(){
  pairGen++; clearInterval(pairTimer); pairTimer=null;
  const live=pairLive; pairLive=null;
  fsField("pairCode").textContent=""; fsField("setupPairPart").hidden=true; pairMsg("");
  if(live && sbClient) sbClient.rpc("tt_pair_cancel", {p_code_hash:live.hash}).then(()=>{}, ()=>{});
}
// The short code ended: the whole dialog closes up when the QR code is already gone.
function pairEnd(msg){
  const qrGone=fsField("setupQrPart").hidden;
  pairStop();
  if(qrGone) setupHide(msg); else pairMsg(msg);
}
function pairTick(){
  const left=Math.ceil((pairLive.ends-Date.now())/1000);
  if(left<=0) pairEnd("The pairing code expired.");
  else fsField("pairCount").textContent="Expires in "+Math.floor(left/60)+":"+String(left%60).padStart(2, "0");
}
// Stores the encrypted pairing row and shows the code. The QR code keeps working when this fails.
function pairPublish(pass){
  const code=pairNew(), gen=++pairGen;
  return pairSeal(code, sb.email, pass)
    .then(row=>sbEnsureClient().then(c=>{
      const ends=Date.now()+PAIR_TTL_MS;
      return sbWithin(c.from("pairing").insert(Object.assign(row, {expires_at:new Date(ends).toISOString()})), SB_REACH_ERROR).then(res=>{
        if(res.error) throw res.error;
        if(gen!==pairGen) return c.rpc("tt_pair_cancel", {p_code_hash:row.code_hash});
        pairLive={hash:row.code_hash, ends};
        fsField("pairCode").textContent=pairShown(code); fsField("setupPairPart").hidden=false;
        pairTick(); pairTimer=setInterval(pairTick, 1000);
      });
    }))
    .catch(e=>{
      if(gen!==pairGen) return;
      const msg=String((e && e.message) || e);
      pairMsg(pairMissing(e) ? "The short code is not ready. Run supabase-schema.sql in Supabase again (docs/supabase-setup.md). The QR code still works."
        : /^Could not/.test(msg) ? msg+". The QR code still works." : "Could not make a short code ("+msg+"). The QR code still works.", true);
    });
}
function setupCode(pass){
  return b64encode(JSON.stringify({v:SETUP_VERSION, url:sb.url, key:sb.key, email:sb.email, password:pass})).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function setupLink(pass){ return location.origin+location.pathname+"#"+SETUP_PREFIX+setupCode(pass); }
function setupDecode(text){
  const raw=String(text), at=raw.indexOf(SETUP_PREFIX), code=(at<0 ? raw : raw.slice(at+SETUP_PREFIX.length)).trim().split(/[\s#]/)[0];
  let d=null;
  try{ d=JSON.parse(b64decode(code.replace(/-/g, "+").replace(/_/g, "/"))); }catch(e){}
  if(!d || typeof d!=="object" || typeof d.v!=="number") throw new Error("This is not a setup code. Scan or paste the whole code again.");
  if(d.v>SETUP_VERSION) throw new Error("This setup code is from a newer version of the app. Tap Update now in Settings, then try again.");
  if(d.v<SETUP_VERSION) throw new Error("This setup code is from an older version of the app. Make a new one on the connected phone.");
  const bad=sbFormProblem(d.url, d.key, d.email, d.password);
  if(bad) throw new Error("The setup code is not complete. "+bad);
  return {url:d.url, key:d.key, email:d.email, password:d.password};
}
function qrLoadLib(){
  if(window.QRCode) return Promise.resolve(window.QRCode);
  return qrLibPromise || (qrLibPromise=loadLib(QR_LIB_URL, QR_LIB_SRI, ()=>window.QRCode, QR_LIB_ERROR, QR_LIB_ERROR).catch(e=>{ qrLibPromise=null; throw e; }));
}
// The module grid from the pinned library, with its own drawing swapped out so it never renders the code to an image.
function setupGrid(text){
  const qr=new window.QRCode(document.createElement("div"), {width:1, height:1, correctLevel:window.QRCode.CorrectLevel.M});
  let grid=null;
  qr._oDrawing={draw:model=>{ grid=model; }};
  qr.makeCode(text);
  return grid;
}
function setupDraw(text){
  const grid=setupGrid(text), n=grid.getModuleCount(), cell=Math.max(3, Math.floor(SETUP_PIXELS/(n+2*SETUP_QUIET))), size=(n+2*SETUP_QUIET)*cell;
  const canvas=fsField("setupQr"), ctx=canvas.getContext("2d");
  canvas.width=canvas.height=size;
  ctx.fillStyle="#fff"; ctx.fillRect(0, 0, size, size);
  ctx.fillStyle="#000";
  for(let r=0; r<n; r++) for(let c=0; c<n; c++) if(grid.isDark(r, c)) ctx.fillRect((c+SETUP_QUIET)*cell, (r+SETUP_QUIET)*cell, cell, cell);
}
function setupMsg(msg, bad){ const el=fsField("setupMsg"); el.textContent=msg||""; el.className=bad ? "hint pin-err" : "hint"; el.hidden=!msg; }
// Back to the password step with the codes, the picture and the password all cleared.
function setupHide(msg){
  setupGen++; clearInterval(setupTimer); setupTimer=null; pairStop();
  fsField("setupText").value=""; fsField("setupPass").value=""; fsField("setupQr").width=0;
  fsField("setupShow").hidden=true; fsField("setupAsk").hidden=false;
  setupMsg(msg);
}
// The QR code and its text go after 60 seconds. A short code that is still showing stays until it expires.
function setupQrEnd(msg){
  if(!pairLive) return setupHide(msg);
  setupGen++; clearInterval(setupTimer); setupTimer=null;
  fsField("setupText").value=""; fsField("setupQr").width=0; fsField("setupQrPart").hidden=true;
  setupMsg(msg);
}
function setupAsk(){
  setupHide("");
  fsField("setupDlg").showModal();
  fsField("setupPass").focus();
}
function setupShow(link){
  const gen=++setupGen, ends=Date.now()+SETUP_SHOW_MS;
  fsField("setupText").value=link; fsField("setupAsk").hidden=true; fsField("setupShow").hidden=false; fsField("setupQrPart").hidden=false; setupMsg("");
  const tick=()=>{
    const left=Math.ceil((ends-Date.now())/1000);
    if(left<=0) setupQrEnd("The QR code was hidden after "+SETUP_SHOW_MS/1000+" seconds.");
    else fsField("setupCount").textContent="Hides in "+left+" seconds";
  };
  tick(); clearInterval(setupTimer); setupTimer=setInterval(tick, 1000);
  return qrLoadLib().then(()=>{ if(gen===setupGen) setupDraw(link); }).catch(e=>{ if(gen===setupGen) setupMsg(e.message, true); });
}
function setupGo(){
  const pass=fsField("setupPass").value;
  if(!pass) return setupMsg("Type the family password.", true);
  if(setupBusy) return Promise.resolve();
  setupBusy=true; setupMsg("Checking the password...");
  return sbEnsureClient()
    .then(c=>sbWithin(c.auth.signInWithPassword({email:sb.email, password:pass}), SB_REACH_ERROR))
    .then(r=>{ if(r.error) throw r.error; return Promise.all([setupShow(setupLink(pass)), pairPublish(pass)]); })
    .catch(e=>{
      const msg=String((e && e.message) || e);
      setupMsg(/invalid login/i.test(msg) ? "That is not the family password." : /^Could not/.test(msg) ? msg : /failed to fetch|network/i.test(msg) ? SB_REACH_ERROR : "Could not check the password ("+msg+")", true);
    })
    .then(()=>{ setupBusy=false; fsField("setupPass").value=""; });
}
function setupCopy(){
  navigator.clipboard && navigator.clipboard.writeText
    ? navigator.clipboard.writeText(fsField("setupText").value).then(()=>toast("Setup code copied"), ()=>toast("Could not copy"))
    : toast("Copying is not supported in this browser");
}
// Fills the connection fields from a setup code and signs in with the password it holds, which goes nowhere else.
function setupApply(got){
  if(sbOn() && (got.url!==sb.url || got.email!==sb.email)) return setFsStatus("Setup code not used. This phone is already connected to another family storage. Disconnect it first."), Promise.resolve();
  fsField("fsUrl").value=got.url; fsField("fsKey").value=got.key; fsField("fsEmail").value=got.email;
  return sbConnect(got.password);
}
// The box on the Connect form: the full link or just the code.
function setupUse(text){
  fsField("fsSetupPaste").value="";
  if(!String(text).trim()){ setFsStatus("Setup code not used. Paste the link or the code first."); return Promise.resolve(); }
  let got;
  try{ got=setupDecode(text); }catch(e){ setFsStatus("Setup code not used. "+e.message); return Promise.resolve(); }
  return setupApply(got);
}
// The box on the Connect form for a short code made on a connected phone. The project address and key come from the
// fields (filled from js/family.js unless this phone has its own). The code decrypts the family email and password, and
// they connect exactly as a scanned setup code does.
function pairProblem(e){
  const msg=String((e && e.message) || e);
  return pairMissing(e) ? "The family storage is not set up for pairing yet. Run supabase-schema.sql in Supabase again (docs/supabase-setup.md)."
    : /failed to fetch|network/i.test(msg) ? SB_REACH_ERROR : msg;
}
function pairUse(text){
  fsField("fsPair").value="";
  const code=pairNormalise(text), url=fsField("fsUrl").value.trim().replace(/\/+$/, ""), key=fsField("fsKey").value.trim();
  const problem=!code ? "Type the code first." : !pairValid(code) ? "It has 6 letters and numbers, like K7P-4QX. Check the code on the other phone."
    : sbProjectProblem(url, key) || (sbOn() && url!==sb.url ? "This phone is already connected to another family storage. Disconnect it first." : "");
  if(problem){ setFsStatus("Pairing code not used. "+problem); return Promise.resolve(); }
  const btn=fsField("fsPairUse");
  btn.disabled=true; setFsStatus("Checking the pairing code...");
  sb.url=url; sb.key=key;
  return Promise.all([pairHash(code), sbEnsureClient()])
    .then(([hash, c])=>sbWithin(c.rpc("tt_pair_claim", {p_code_hash:hash}), SB_REACH_ERROR))
    .then(res=>{
      if(res.error) throw res.error;
      const claimed=res.data || {};
      if(claimed.status==="slow") throw new Error("Too many tries just now. Wait a minute, then try again.");
      if(claimed.status!=="ok") throw new Error("That pairing code is wrong or has run out. Check the code on the other phone, or make a new one there.");
      return pairOpen(code, claimed);
    })
    .then(got=>{
      const bad=sbFormProblem(url, key, got.email, got.password);
      if(bad) throw new Error("The pairing code is not complete. "+bad);
      return setupApply({url, key, email:got.email, password:got.password});
    })
    .catch(e=>setFsStatus("Pairing code not used. "+pairProblem(e)))
    .then(()=>{ btn.disabled=false; });
}
// ---- First sign-in: copy everything on this phone up, read it back, then switch ----
const SB_BATCH=200, SB_PAGE=1000;
let sbLines=[], sbFirstPull=false;
// A phone that has never synced takes the store's PIN; a connected one only when its stamp is newer.
function isFirstSync(){ return sbOn() || sbFirstPull ? sbFirstPull : !loadSync().sha; }
const rkey=r=>r.kind+"|"+r.key;
function sbCheck(res){ if(res.error) throw res.error; return res.data; }
// Postgres drops trailing zeros of the fraction, so pad it before comparing two server times as text.
function tsKey(s){ return String(s||"").replace(/\.(\d+)/, (m, f)=>"."+f.padEnd(6, "0")); }
function maxTs(rows, cur){ return rows.reduce((m, r)=>r.server_at && (m==null || tsKey(r.server_at)>tsKey(m)) ? r.server_at : m, cur); }
// What the last sync saw, in the form toRecords wants: each person's slot and when a delete happened.
function sbPrev(){
  const prev={};
  Object.keys(sb.ps).forEach(n=>{ prev["person|"+n]={body:{slot:sb.ps[n]}}; });
  Object.keys(sb.d).forEach(k=>{ prev[k]=Object.assign(prev[k]||{}, {deleted_at:sb.d[k]}); });
  return prev;
}
function sbLocalRows(){ return toRecords(state, Date.now(), sbPrev()); }
function sbMarkSent(r){ sb.h[rkey(r)]=rowHash(r); if(r.deleted_at!=null) sb.d[rkey(r)]=r.deleted_at; }
// Remembers what the server holds for people (their slot).
function sbNote(rows){
  rows.forEach(r=>{ if(r.kind==="person" && Number.isInteger((r.body||{}).slot)) sb.ps[r.key]=r.body.slot; });
}
// A program body without its version, which is the server's to count.
const sbProgramText=body=>recCanon(Object.assign({}, body, {version:undefined}));
// Remembers the stored version of a program only once this phone holds that program, so the next save is
// checked against what this phone has really seen. A program held back by an open workout is kept in
// sb.held and fetched again on every pull.
function sbNotePrograms(rows, held){
  rows.forEach(r=>{
    if(r.kind!=="program") return;
    if(held.indexOf(r.key)>=0){ sb.held[r.key]=1; return; }
    delete sb.held[r.key];
    if(state.programs[r.key] && sbProgramText(state.programs[r.key])===sbProgramText(r.body)) sb.pv[r.key]=+(r.body||{}).version||0;
  });
}
async function sbUpload(rows, onProgress){
  for(let i=0; i<rows.length; i+=SB_BATCH){
    const batch=rows.slice(i, i+SB_BATCH);
    sbCheck(await sbClient.from("records").upsert(batch.map(r=>Object.assign({by:"app"}, r)), {onConflict:"kind,key"}));
    batch.forEach(sbMarkSent);
    if(onProgress) onProgress(Math.min(i+SB_BATCH, rows.length), rows.length);
  }
}
// Every row of a table changed since `cursor` (all rows when null), a page at a time. Rows written in one
// statement share a server_at, so the next page starts at the last time seen and skips what it already has.
async function sbFetchSince(table, cursor, idOf){
  const out=[], seen=new Set();
  let from=cursor, op="gt";
  for(;;){
    let q=sbClient.from(table).select("*").order("server_at", {ascending:true});
    q=table==="records" ? q.order("kind").order("key") : q.order("person").order("session_key");
    if(from) q=q[op]("server_at", from);
    const page=sbCheck(await q.limit(SB_PAGE)), fresh=page.filter(r=>!seen.has(idOf(r)));
    fresh.forEach(r=>{ seen.add(idOf(r)); out.push(r); });
    if(page.length<SB_PAGE || !fresh.length) return out;
    from=page[page.length-1].server_at; op="gte";
  }
}
// Why the server's rows do not stand for the ones this phone sent: a row missing, older, or not deleted.
function sbCompare(local, server){
  const by={}, bad=[];
  server.forEach(r=>{ by[rkey(r)]=r; });
  local.forEach(r=>{
    const s=by[rkey(r)];
    if(!s) bad.push(r.kind+" "+r.key+" is missing");
    else if((+s.updated_at||0)<(+r.updated_at||0)) bad.push(r.kind+" "+r.key+" is older on the server");
    else if(r.deleted_at!=null && s.deleted_at==null) bad.push(r.kind+" "+r.key+" is not deleted on the server");
  });
  return bad;
}
// A payload for mergeInData from server rows. Goals and weights follow the accounts on this phone, not
// the slots of whoever wrote them.
function sbPayload(rows){
  const data=fromRecords(rows), people={};
  rows.forEach(r=>{ if(r.kind==="person") people[r.key]=r.body||{}; });
  data.goals=state.people.map(n=>(people[n]||{}).goal||"");
  data.weights=state.people.map(n=>(people[n]||{}).weight||"");
  data.programIds={};
  Object.keys(people).forEach(n=>{ if(people[n].programId) data.programIds[n]={id:people[n].programId, updatedAt:people[n].programIdAt||0}; });
  return data;
}
// Merges server rows into this phone. A row identical to what this phone last sent or applied is skipped,
// which keeps an echo of its own write from redrawing the screen.
function sbApplyRows(rows){
  const fresh=rows.filter(r=>sb.h[rkey(r)]!==rowHash(r));
  sbNote(rows);
  if(!fresh.length){ sbNotePrograms(rows, []); return {added:0, updated:0}; }
  captureDraft();
  const payload=sbPayload(fresh), tally=mergeInData(payload, false, true);
  sbNotePrograms(rows, tally.held||[]);
  overwritePerPerson("wellness", payload.wellness);
  fresh.forEach(r=>{ if(r.deleted_at!=null && REC_STUB_KINDS.indexOf(r.kind)>=0) sb.d[rkey(r)]=r.deleted_at; });
  const mine={};
  sbLocalRows().forEach(r=>{ mine[rkey(r)]=r; });
  fresh.forEach(r=>{
    const m=mine[rkey(r)];
    if(m && (rowHash(m)===rowHash(r) || (r.deleted_at!=null && m.deleted_at!=null))) sb.h[rkey(r)]=rowHash(m);
  });
  sbSave(); save(); renderPeople(); renderView();
  return tally;
}
function sbSay(msg, replaceLast){
  if(replaceLast && sbLines.length) sbLines[sbLines.length-1]=msg; else sbLines.push(msg);
  sbRenderProgress();
}
function sbRenderProgress(){
  const el=fsField("fsProgress"); if(!el) return;
  el.hidden=!sbLines.length;
  el.innerHTML=sbLines.map(l=>'<div>'+esc(l)+'</div>').join("");
}
// The automatic migration: upload every account on this phone (the table merges newest-wins, so two phones
// holding the same accounts never duplicate), read it all back, and only when it matches switch over.
// Nothing on the phone is deleted, whatever the result.
async function sbMigrate(){
  sbLines=[]; sb.h={}; sb.d={};
  sbFirstPull=true;
  try{
    const local=sbLocalRows(), accounts=state.people.filter(Boolean).length;
    sbSay("Reading this phone: "+local.length+" records from "+accounts+(accounts===1 ? " account." : " accounts."));
    setFsStatus("Uploading..."); sbSay("Uploading 0 of "+local.length+"...");
    await sbUpload(local, (done, all)=>sbSay("Uploading "+done+" of "+all+"...", true));
    setFsStatus("Checking..."); sbSay("Reading it all back...");
    const server=await sbFetchSince("records", null, rkey), bad=sbCompare(local, server);
    if(bad.length){
      sbSay(bad.length+(bad.length===1 ? " record does" : " records do")+" not match, so this phone stays on GitHub sync:");
      bad.slice(0, 5).forEach(b=>sbSay(b));
      setFsStatus("Check failed: "+bad.length+" differ. Still on GitHub sync.");
      return false;
    }
    sbApplyRows(server);
    sb.cursor=maxTs(server, null); sb.mode="supabase";
    sbSave();
    sbSay("All "+local.length+" records match. This phone now uses family storage. Nothing was deleted from this phone.");
    renderFamilyStorage(); setFsStatus("Connected as "+sb.email+". "+local.length+" records copied and checked.");
    return true;
  }catch(e){
    sbSay("Stopped: "+String((e && e.message) || e)+". This phone stays on GitHub sync.");
    setFsStatus("Upload failed ("+String((e && e.message) || e)+")");
    return false;
  }finally{ sbFirstPull=false; }
}
// ---- Ongoing sync: send what changed, pull what is newer, listen for changes ----
// save() is unchanged and writes localStorage first. What changed is found by comparing toRecords(state)
// with the hash of each row as last sent or applied (sb.h), so edits made offline simply stay different
// until they reach the server.
const SB_GONE_KINDS=["measurement","suggestion","program_change","coach_question"];
const SB_DEBOUNCE_MS=1500, SB_TICK_MS=30000, SB_REALTIME_MS=250;
let sbRunning=null, sbAgain=false, sbSoon=null, sbWired=false, sbTicker=null, sbChannel=null, sbQueue=[], sbQueueTimer=null, sbSignInNeeded=false;
// Rows to send, and the keys among them that are deletions of rows this phone no longer has.
function sbOutbox(){
  const rows=sbLocalRows(), live=new Set(), out=[], gone=new Set();
  rows.forEach(r=>{ live.add(rkey(r)); if(sb.h[rkey(r)]!==rowHash(r)) out.push(r); });
  Object.keys(sb.h).forEach(k=>{
    const at=k.indexOf("|"), kind=k.slice(0, at);
    if(live.has(k) || SB_GONE_KINDS.indexOf(kind)<0) return;
    out.push({kind:kind, key:k.slice(at+1), person:null, body:{}, updated_at:0, deleted_at:Date.now()});
    gone.add(k);
  });
  return {rows:out.filter(r=>r.kind!=="program"), programs:out.filter(r=>r.kind==="program" && !sbClashes[r.key]), gone:gone};
}
async function sbFlush(){
  const box=sbOutbox();
  try{
    if(box.rows.length) await sbUpload(box.rows);
    box.gone.forEach(k=>{ delete sb.h[k]; delete sb.d[k]; });
    for(const r of box.programs) await sbPushProgram(r);
  }finally{ sbSave(); }
  return box.rows.length+box.programs.length;
}
// A program is saved with save_program, which only accepts the edit if the stored version is the one this
// phone last saw. 'conflict' means someone saved it first: the edit stays here, behind the clash warning.
const sbClashes={};
async function sbPushProgram(r){
  const base=+sb.pv[r.key]||0, res=await sbClient.rpc("save_program", {id:r.key, body:r.body, base_version:base});
  if(res.error) throw res.error;
  if(res.data==="conflict") return sbProgramClash(r.key);
  sb.pv[r.key]=base+1;
  if(state.programs[r.key]){ state.programs[r.key].version=base+1; save(); }
  sbMarkSent(r);
}
async function sbProgramClash(id){
  const row=sbCheck(await sbClient.from("records").select("*").eq("kind", "program").eq("key", id))[0];
  if(!row) return;
  sb.pv[id]=+row.body.version||0;
  sbClashes[id]=row.body;
  if(activeTab==="edit") renderEdit();
  toast(((row.body.updatedBy || "Someone")+" changed a program on another phone"));
}
function sbClashReload(id){
  state.programs[id]=clone(sbClashes[id]); delete sbClashes[id];
  sbLocalRows().filter(r=>r.kind==="program" && r.key===id).forEach(sbMarkSent);
  sbSave(); save(); renderEdit();
}
function sbClashKeep(id){ delete sbClashes[id]; renderEdit(); sbSyncNow(true); }
// Programs the people rows point at but this phone does not hold yet.
async function sbMissingPrograms(rows){
  const have=new Set(Object.keys(state.programs)), need=[], extra=[];
  rows.forEach(r=>{ if(r.kind==="program") have.add(r.key); });
  rows.forEach(r=>{ const id=r.kind==="person" && (r.body||{}).programId; if(id && !have.has(id) && need.indexOf(id)<0) need.push(id); });
  for(const id of need) extra.push.apply(extra, sbCheck(await sbClient.from("records").select("*").eq("kind", "program").eq("key", id)));
  return extra;
}
// Once per phone: a stored version recorded by an older build may be one this phone never adopted. Where the
// local program is older than it (or no longer matches what was last sent), the version is forgotten and the
// program is fetched again, so a save cannot pass for the newer stored one.
function sbRepairPrograms(){
  if(sb.fixed) return;
  const rows={};
  sbLocalRows().forEach(r=>{ if(r.kind==="program") rows[r.key]=r; });
  Object.keys(sb.pv).forEach(id=>{
    const mine=state.programs[id], row=rows[id], sent=sb.h["program|"+id];
    if(mine && (+mine.version||0)>sb.pv[id]) return;
    if(mine && (+mine.version||0)===sb.pv[id] && (!sent || !row || sent===rowHash(row))) return;
    delete sb.pv[id]; sb.held[id]=1;
  });
  sb.fixed=true; sbSave();
}
// Programs a draft held back, fetched again until this phone adopts them.
async function sbHeldPrograms(rows){
  const have=new Set(rows.filter(r=>r.kind==="program").map(r=>r.key)), extra=[];
  for(const id of Object.keys(sb.held)) if(!have.has(id)) extra.push.apply(extra, sbCheck(await sbClient.from("records").select("*").eq("kind", "program").eq("key", id)));
  return extra;
}
// Only rows with a server_at after the cursor, never the whole store.
async function sbPull(){
  const rows=await sbFetchSince("records", sb.cursor, rkey), all=rows.concat(await sbMissingPrograms(rows), await sbHeldPrograms(rows));
  if(!all.length) return 0;
  const tally=sbApplyRows(all);
  sb.cursor=maxTs(rows, sb.cursor);
  sbSave();
  return tally.added+tally.updated;
}
async function sbSessionOk(){
  const res=await sbClient.auth.getSession();
  sbSignInNeeded=!(res.data && res.data.session);
  if(sbSignInNeeded){ setFsStatus("Sync failed: signed out. Open Admin and sign in again."); renderFamilyStorage(); }
  return !sbSignInNeeded;
}
async function sbCycle(quiet){
  if(navigator.onLine===false){ setFsStatus("Offline. Edits are kept and sync when this phone is back online."); return; }
  setFsStatus("Syncing...");
  try{
    await sbEnsureClient();
    if(!(await sbSessionOk())) return;
    sbRepairPrograms();
    const sent=await sbFlush(), got=await sbPull();
    await sbPullDrafts();
    setFsStatus("Synced "+new Date().toLocaleTimeString()+" - "+sent+" sent, "+got+" received");
    if(!quiet) toast("Synced"); else if(got) toast("Synced - "+got+" update"+(got===1 ? "" : "s")+" pulled");
  }catch(e){
    setFsStatus("Sync failed ("+String((e && e.message) || e)+")");
    if(!quiet) toast("Sync failed");
  }
}
// One cycle at a time. A request that arrives while one runs makes a follow-up run.
function sbSyncNow(quiet){
  if(!sbOn()) return Promise.resolve();
  if(sbRunning){ sbAgain=true; return sbRunning; }
  sbRunning=sbCycle(quiet).then(function(){ sbRunning=null; if(sbAgain){ sbAgain=false; sbSyncSoon(); } });
  return sbRunning;
}
function sbSyncSoon(){
  clearTimeout(sbSoon);
  sbSoon=setTimeout(function(){ sbSoon=null; sbSyncNow(true); }, SB_DEBOUNCE_MS);
}
function sbRealtime(payload){
  if(!sbOn() || !payload || !payload.new || !payload.new.kind) return;
  sbQueue.push(payload.new);
  clearTimeout(sbQueueTimer);
  sbQueueTimer=setTimeout(function(){
    const rows=sbQueue; sbQueue=[];
    try{ sbApplyRows(rows); }catch(e){ setFsStatus("Sync failed ("+String((e && e.message) || e)+")"); }
  }, SB_REALTIME_MS);
}
function sbSubscribe(){
  sbUnsubscribe();
  sbChannel=sbClient.channel("tt-family").on("postgres_changes", {event:"*", schema:"public", table:"records"}, sbRealtime)
    .on("postgres_changes", {event:"*", schema:"public", table:"drafts"}, p=>{ if(p && p.new) sbApplyDraft(p.new); }).subscribe();
}
function sbUnsubscribe(){ if(sbChannel && sbClient) sbClient.removeChannel(sbChannel); sbChannel=null; }
// Syncs when the phone is back online, when the app comes back into view, and every 30 seconds while it is in view.
function sbWire(){
  if(sbWired) return;
  sbWired=true;
  window.addEventListener("online", ()=>sbSyncNow(true));
  document.addEventListener("visibilitychange", ()=>{ if(document.visibilityState==="visible") sbSyncNow(true); else sbFlushDrafts(); });
  sbTicker=setInterval(()=>{ if(document.visibilityState==="visible") sbSyncNow(true); }, SB_TICK_MS);
}
// Runs on open and after a sign-in on a phone that is already switched over.
async function sbStart(){
  if(!sbOn()) return;
  try{
    await sbEnsureClient();
    if(!(await sbSessionOk())) return;
    sbSubscribe(); sbWire();
    renderFamilyStorage();
    await sbSyncNow(true);
  }catch(e){ setFsStatus("Sync failed ("+String((e && e.message) || e)+")"); }
}
function sbStop(){
  sbUnsubscribe();
  clearTimeout(sbSoon); clearTimeout(sbQueueTimer); sbQueue=[];
  Object.keys(sbDraftTimers).forEach(k=>clearTimeout(sbDraftTimers[k]));
  sbDraftTimers={}; sbDraftHash={}; sbChips={};
  Object.keys(sbClashes).forEach(k=>delete sbClashes[k]);
}
// ---- Drafts: the form being typed, shared between the phones ----
// One drafts row per person and session (the key formDrafts already uses, person|session). The body holds
// the form, the extras added for today and the workout timer. The newest edit wins; an incoming draft for the
// form that is open applies unless this phone typed in it in the last 10 seconds, and then it waits behind a
// "load?" chip. Drafts older than 12 hours are ignored.
const SB_DRAFT_MS=1500, SB_TYPED_MS=10000;
let sbDraftTimers={}, sbDraftHash={}, sbLocalAt={}, sbLastTyped={}, sbChips={};
function sbTyped(){ sbLastTyped[draftKey()]=Date.now(); }
function sbDraftBody(key){
  const d=formDrafts[key];
  return d ? {draft:d, extras:formExtras[key]||[], timer:sessionTimers[key]||null} : null;
}
function sbDraftHashOf(key){ const b=sbDraftBody(key); return b ? recHash(recCanon(b)) : "gone"; }
// Called whenever the drafts are saved: schedules a send for each draft that now differs from what the
// server last had from this phone.
function sbDraftsSaved(){
  if(!sbOn()) return;
  Object.keys(formDrafts).concat(Object.keys(sbDraftHash)).forEach(key=>{
    const now=sbDraftHashOf(key);
    if(sbDraftHash[key]===now || (now==="gone" && sbDraftHash[key]===undefined)) return;
    sbLocalAt[key]=Date.now();
    if(now==="gone") delete sbChips[key];
    clearTimeout(sbDraftTimers[key]);
    sbDraftTimers[key]=setTimeout(()=>sbSendDraft(key), SB_DRAFT_MS);
  });
}
async function sbSendDraft(key){
  delete sbDraftTimers[key];
  const body=sbDraftBody(key), hash=sbDraftHashOf(key), at=Date.now(), cut=key.lastIndexOf("|");
  if(!sbOn() || navigator.onLine===false || sbDraftHash[key]===hash) return;
  const row={person:key.slice(0, cut), session_key:key.slice(cut+1), body:body||{}, updated_at:at, deleted_at:body ? null : at, device:sb.device};
  try{
    sbCheck(await sbClient.from("drafts").upsert(row, {onConflict:"person,session_key"}));
    sbDraftHash[key]=hash;
    if(!body) delete sbDraftHash[key];
  }catch(e){}
}
// Sends what is waiting now, for when the app is about to go to the background.
function sbFlushDrafts(){ Object.keys(sbDraftTimers).forEach(key=>{ clearTimeout(sbDraftTimers[key]); sbSendDraft(key); }); }
function sbFormOpen(key){ return activeTab==="log" && draftKey()===key; }
function sbTakeDraft(row){
  const key=row.person+"|"+row.session_key, body=row.body||{};
  if(row.deleted_at!=null || !body.draft){
    delete formDrafts[key]; delete formExtras[key]; delete restStarts[key]; delete exTicks[key]; delete sbDraftHash[key];
  } else {
    formDrafts[key]=body.draft;
    if((body.extras||[]).length) formExtras[key]=body.extras; else delete formExtras[key];
    if(body.timer) sessionTimers[key]=body.timer;
    sbDraftHash[key]=sbDraftHashOf(key);
  }
  sbLocalAt[key]=+row.updated_at||Date.now();
  delete sbChips[key];
  saveDrafts();
  if(sbFormOpen(key)) renderView();
}
function sbApplyDraft(row){
  if(!sbOn() || !row || row.device===sb.device || state.people.indexOf(row.person)<0) return;
  const key=row.person+"|"+row.session_key, now=Date.now(), at=+row.updated_at||0;
  if(now-at>DRAFT_TTL_MS || (sbLocalAt[key]||0)>=at) return;
  if(row.deleted_at==null && sbDraftHash[key]===recHash(recCanon(row.body||{}))) return;
  if(row.deleted_at!=null && !formDrafts[key]) return;
  if(sbFormOpen(key) && now-(sbLastTyped[key]||0)<SB_TYPED_MS){
    if(row.deleted_at==null){ sbChips[key]=row; sbShowChip(); }
    return;
  }
  sbTakeDraft(row);
}
// The "Updated on another phone - load?" chip, at the top of the open Session form of the person it is for.
function sbShowChip(){
  const old=document.getElementById("draftChip"); if(old && old.remove) old.remove();
  const key=draftKey(), row=sbChips[key], view=document.getElementById("view");
  if(!row || activeTab!=="log" || !view) return;
  view.insertAdjacentHTML("afterbegin", '<div class="card coach-card" id="draftChip"><div class="flex-between"><div>Updated on another phone - load?</div>'
    + '<div class="row" style="gap:6px"><button class="mini pc-approve" id="draftChipLoad">Load</button><button class="mini" id="draftChipKeep">Keep mine</button></div></div></div>');
  document.getElementById("draftChipLoad").onclick=()=>sbTakeDraft(row);
  document.getElementById("draftChipKeep").onclick=()=>{ delete sbChips[key]; sbShowChip(); };
}
async function sbPullDrafts(){
  const rows=await sbFetchSince("drafts", sb.dcursor, r=>r.person+"|"+r.session_key);
  rows.forEach(sbApplyDraft);
  if(rows.length){ sb.dcursor=maxTs(rows, sb.dcursor); sbSave(); }
}
// ==== end Family storage ====
fsField("fsConnect").onclick=()=>sbConnect();
fsField("fsDisconnect").onclick=sbDisconnect;
fsField("fsSyncBtn").onclick=()=>sbSyncNow(false);
fsField("fsShowSetup").onclick=setupAsk;
fsField("fsSetupUse").onclick=()=>setupUse(fsField("fsSetupPaste").value);
fsField("fsPairUse").onclick=()=>pairUse(fsField("fsPair").value);
fsField("fsPair").onkeydown=e=>{ if(e.key==="Enter") pairUse(fsField("fsPair").value); };
fsField("setupGo").onclick=setupGo;
fsField("setupPass").onkeydown=e=>{ if(e.key==="Enter") setupGo(); };
fsField("setupClose").onclick=()=>fsField("setupDlg").close();
fsField("setupHideBtn").onclick=()=>setupHide("");
fsField("pairCancel").onclick=()=>pairEnd("The pairing code was cancelled.");
fsField("setupCopy").onclick=setupCopy;
fsField("setupText").onfocus=function(){ this.select(); };
fsField("setupDlg").addEventListener("close", ()=>setupHide(""));
document.addEventListener("visibilitychange", ()=>{ if(document.visibilityState==="hidden") setupHide(""); });

// A setup code that came in the address: the Family storage form is filled and Connect runs with the password held in
// memory only. A phone with no account yet keeps it until the first account exists.
let setupPending=null;
function openFamilyStorage(){
  document.getElementById("settingsBtn").onclick();
  setSettingsTab("admin");
  fsField("fsCfg").open=true;
}
function setupOpen(got){
  const noPin=!hasPin();
  openFamilyStorage();
  return setupApply(got).then(()=>{ if(!adminUnlocked && noPin && hasPin()) renderAdminGate(); });
}
function setupReceive(raw){
  let got;
  try{ got=setupDecode(raw); }catch(e){ showUpdateResult("Setup code not used", e.message); return Promise.resolve(); }
  if(!state.people[0]){ setupPending=got; return Promise.resolve(); }
  return setupOpen(got);
}
function setupResume(){
  const got=setupPending; setupPending=null;
  return got ? setupOpen(got) : Promise.resolve();
}

function renderHelp(){
  // Design v3: each section is a fold-out panel, all closed, so the Guide opens as
  // a contents list. A numbered title ("3 &middot; Time it...") keeps its number
  // as the badge; Home and Quick tips get an icon instead.
  function card(title, body){
    const m=/^(\d+) &middot; (.*)$/.exec(title);
    const badge = m ? m[1] : ico(title==="Home"?"home":"check");
    return '<details class="card guide-sec"><summary><span class="g-badge">'+badge+'</span>'
      + '<span class="g-title">'+(m?m[2]:title)+'</span><span class="log-chev">'+ico("chevron")+'</span></summary>'
      + '<div class="g-body">'+body+'</div></details>';
  }
  function p(t){ return '<p style="margin:0 0 9px">'+t+'</p>'; }
  var h='<button class="mini" id="guideBack" style="margin-bottom:12px">'+ico("back")+'Back</button>';
  h+='<div class="card"><h3 style="margin-bottom:6px">How to use this tracker</h3>'
    +'<div class="hint" style="margin-bottom:0">A training + health log for up to two people sharing a device. Log each workout and it tells you what to aim for next time. Works offline, saves only on this device - nothing sent anywhere. Tap a section to open it.</div></div>';

  h+=card('Home',
      p('The app opens on <b>Home</b> - your at-a-glance hub for the selected person: <b>today\'s session</b> (with a <b>Log it</b> shortcut, and a ticked line for anything else you\'ve already saved today - the run on a run + core day), the <b>Coach</b> note for that session, from Friday evening to Monday a short <b>Week review</b> (training days done out of planned, the week\'s volume against the week before, PRs, and the start of the coach\'s weekly note, in whole sentences, once Friday\'s coaching has run), quick tiles (sessions &amp; volume this week, latest bodyweight with its trend, total sessions), your <b>last session</b>, your <b>last Zone 2 run</b> and <b>last intervals</b> (a card each, since one "last run" only ever showed whichever came most recently - each shows its best pace - the intervals card converts your fastest treadmill speed to a pace so the two read the same way - average and max HR, and the time-in-zone bar), <b>sleep &amp; recovery</b>, the <b>estimated 5k</b>, your <b>heart rate zones</b>, and <b>what the week trains</b> at the bottom. Today\'s food sits under the tiles once you use the Food pane, then <b>Measurements due</b> when it\'s been 4 weeks. Your bodyweight trend and goals are in <b>Progress &gt; Body</b>. A card with nothing to show stays hidden. The arrows jump to the full <b>History</b>, <b>Food</b> etc.')
     +p('<b>Questions from your coach</b> show on Home, under the coach note, when your coach needs an answer. Each one says why it is asked. Type your answer and tap <b>Save</b>: the question folds to a one-line <b>Answered</b> row and the answer syncs to your coach, who reads it at the next review and then closes the question. Tap <b>Edit</b> on an answered row to change what you wrote. Each person sees only their own questions, and a half-typed answer is kept if you switch person.')
     +p('<b>What the week trains</b> adds up the <b>planned</b> sets per muscle across every session in your week, so a gap in the program is visible before it costs you months. It counts what is <i>programmed</i> rather than what you logged - that makes it a check on the plan, not on your attendance - and it skips <b>Optional</b> sessions, since those are not part of the week, and leaves out <b>mobility drills and flexibility tests</b>, which aren\'t training sets. Anything with no work at all is named underneath. Sessions marked for the other person are left out, so you each see your own week.')
     +p('<b>Each bar shows two things:</b> the grey track is what the week <i>plans</i>, and the fill in your colour over it is what you have actually <b>ticked</b> so far, with the count reading ticked/planned. It resets each Monday. Ticks only started being saved on 6 Oct, so the done side begins from then rather than filling in your history, and a muscle only moves when you tick the set - logging the numbers alone won\'t do it.')
     +p('<b>A muscle doing the lift counts a full set; one helping counts a half.</b> Bench press is a set of chest plus half a set each of triceps and front delts, which is why counts can land on a half. <b>Shoulders are three bars</b>: front delts (pressing), side delts (lateral raises) and rear delts (face pulls, rows), because pressing alone used to make the shoulders look well trained while the side delts got almost nothing. Squats and lunges count quads, glutes and adductors but not hamstrings, which barely work in a squat, and a dead hang counts as grip. Counting helpers the same as prime movers would make every chest day look like a triceps day; counting them not at all - which is what this used to do - hid most of the work your arms actually get, since they only ever got credit for their own isolation sets. Half is the usual convention rather than a measured fact, so read this as a <b>balance check, not a dose</b>. Running isn\'t sets, so it isn\'t counted here - it has its own pane in Progress.')
     +p('<b>The five tabs</b> are <b>Home</b>, <b>Session</b> (today\'s workout, to log), <b>History</b>, <b>Progress</b> (with <b>Lifts</b>, <b>Run</b> once you\'ve logged a run, <b>Flex</b> once you\'ve logged a mobility test, and <b>Body</b> side by side at the top, plus <b>Food</b> once a meal or a food target exists) and <b>Program</b>.')
     +p('<b>Heart rate zones</b> shows your max, resting and threshold HR plus the bpm range of each training zone (Z1 warm up through Z5 maximum), straight from your Garmin settings. Runs that Garmin has linked also get a <b>zone bar</b> under them on Home and in History - which zones you actually spent the run in, and how long in each.')
     +p('<b>Sleep &amp; recovery</b> appears on Home only if you <b>wear your watch overnight</b> - your last night\'s sleep, its stages as one coloured bar (deep, REM, light, awake), sleep score, overnight HRV, resting and overnight heart rate, breathing rate and, once Garmin has enough to go on, a readiness score. Nights you didn\'t wear it are simply not there, and with no nights at all the card doesn\'t appear. Worth knowing: <b>HRV needs about three weeks</b> of consistent overnight wear before Garmin will call a reading high or low - you\'ll see the number well before the verdict.')
     +p('<b>Estimated 5k</b> is what you\'d likely run a 5k in right now. Your <b>coach</b> works it out from your logged runs, using Garmin\'s own race prediction as one input rather than gospel - that prediction comes from a VO₂max model and reads optimistic when you\'ve only done easy runs. The card says what the estimate is based on and how confident it is; before the coach has looked, it shows Garmin\'s raw number marked <b>unreviewed</b>. Expect <b>low confidence</b> until you do a hard effort or a time trial - that\'s the single best thing to make it accurate.')
     +p('<b>Updating your zones:</b> they only refresh when someone runs the zone sync on the laptop, because zones barely ever change so it isn\'t worth doing automatically. After changing them on Garmin, run <code>python mcp-garmin/server.py --hrzones training-garmin</code> (or the same command with the second person\'s server name). That refreshes the ranges <i>and</i> tidies up past runs - filling in a missing zone bar, and restoring the run itself into the exercise list on any older cardio session that only shows the <b>Garmin</b> summary line. It\'s safe to re-run any time - it does nothing when nothing has changed.'));

  h+=card('1 &middot; Pick who you are',
      p('A brand-new install starts blank - no accounts, no program. <b>Create your account</b> with a name and a colour swatch to get going; nothing else is needed. A second person can join the same device later via <b>+ Add</b> next to the name toggle (or skip it and stay solo).')
     +p('Use the <b>name toggle</b> top-right to switch. Each account has its own colour, chosen at creation (or changed later in Settings) - the whole app\'s accent follows whoever\'s selected. The other account\'s colour is greyed out in the picker so you can\'t both end up looking the same. Everything you log and every suggestion belongs to that person. You can switch person <b>mid-entry without losing</b> what you\'ve typed - handy for logging both of you from one phone; a toast confirms when your part is restored.')
     +p('The <b>gear</b> (top-right) opens <b>Settings</b> on its <b>Profile</b> tab: change your <b>name, colour, bodyweight</b> and <b>goals</b>, and choose what the app shows you (section 9). At the top you can switch <b>dark / light</b> theme, open this <b>Guide</b> or tap <b>Update now</b>. The <b>Admin</b> tab, behind a family PIN, holds export / import, cloud sync and deleting an account. The header shows today\'s date and the screen you\'re on; the highlighted name beside it is whose sets you\'re entering. Renaming an existing account <b>asks first</b>, since it orphans past history under the old name. <b>Delete this account</b> (Admin) frees the slot up for someone else - your logged history stays saved under your old name rather than being erased, same as renaming.'));

  h+=card('2 &middot; Log a workout',
      p('Tap the <b>Session</b> tab (or <b>Log it →</b> on Home), then choose the session and date. The date auto-picks the right session for that weekday. Because Session is its own tab, you can nip to History mid-workout to check last week\'s numbers and come straight back - what you\'ve typed is still there.')
     +p('Type <b>weight</b> and <b>reps</b> per set - phones pop a <b>number pad</b> for any column that takes a number, including ones like <i>Distance (m)</i> or <i>Min</i>, while columns that need real typing (a <i>Time</i> or <i>Pace</i> such as 7:20, or <i>Notes</i>) keep the full keyboard. Enter the first set\'s weight and the rest auto-fill to match. Tap a set\'s <b>&#10003;</b> when done: it fills in your colour, fills empty reps with the target (the top of a range) on any exercise with a <b>Reps</b> column, and turns the row gold with a <b>PR</b> badge right away if that weight beats your best. Only the first set to reach the new weight gets the badge, not the later sets at the same weight. Use <b>+ set</b> / <b>- set</b> to change set count.')
     +p('<b>The grey numbers in the boxes are your target.</b> On a weight x reps lift the empty weight box shows the weight to aim for and the reps box shows the rep range. Any other exercise with a <b>Reps</b> column, such as a jump, shows the reps to aim for. The rule: when every set last time reached the top of the range, aim one step heavier, otherwise aim for the same weight again. Tick a set with the weight box empty and it fills in the target weight, even if you typed the reps. Tick one with both boxes empty and it also fills in the top rep. Warm-up sets keep the plain labels. A small tag beside the target can say <b>Stalled</b> (three sessions at one weight with no extra reps, worth telling your coach) or <b>Up one step</b> (you earned more weight but the app does not know this machine\'s step yet, so try the smallest increase). When your coach sets a target of its own, the note under the exercise says so with its reason. An exercise with <b>levels</b>, such as leg raises, has a <b>Level</b> picker on each set instead of only a weight. Each set starts on the level to aim for, and changing the first set changes the sets below it. The lines above the sets show last time\'s levels and reps and the level to aim for. When every set reaches the top of the range, the next session aims one level up (tag <b>Next level</b>). After the hardest level the tag says <b>Ready for load</b>: add a small weight in the kg box. Its record is the hardest level reached, then the most added weight, then the most reps. Switch targets off for yourself in Settings (<b>Progression targets</b>), or for one exercise with the switch under its <b>wrench</b>.')
     +p('The <b>Last</b> column shows <b>the most recent time that person did that exercise, in any session</b> (as "3d" or "2w" - hover for the date). It follows the <i>movement</i>, not the session, so on a week where a lift appears on more than one day you are always beating your latest number rather than one from a week ago - and it never goes blank just because a session was renamed or rebuilt. When the number came from a different session, a <b>🕑</b> line above the table says which one. An exercise you have never logged shows no date at all. Warm-ups written as a percentage (e.g. "40%x8") show the actual kg for <b>you</b> - worked out from your own last top set for that exercise (and from today\'s weight once you type one), so each person gets their own warm-up numbers.')
     +p('<b>Machine settings</b> (seat height, pins) are <b>shown on the exercise</b> whenever there are any - no tapping needed when you\'re stood at the machine. They are <b>each person\'s own</b>: tap the <b>wrench</b> next to the name to write or change yours - switch person and you see theirs. You can do it <b>mid-session</b>, they\'re kept for next time under that exercise\'s name (so the same machine in two sessions shares them), and only you can change them - your coach can read them but not write them. Instructions and tips come from your coach in the note under the exercise instead. The wrench stays highlighted when you have settings stored.')
     +p('<b>On the Smith machine</b> appears as a tick on anything done with a barbell - bench, squats, shoulder press, deadlift, RDL, hip thrust. It is <b>only a label for your coach</b>: the weight counts the same either way, so your trend and your PRs are unaffected and the lift stays one history rather than splitting in two. It shows on the session in <b>History</b> so you can see which ones were Smith. The tick is each person\'s own, so it stays put when you swap person and back mid-session.')
     +p('<b>Tap a set number</b> to mark that set as a <b>warm-up</b> (it shows <b>W</b>). Warm-up sets are excluded from your volume total, PRs and the muscle map - so they don\'t inflate your numbers.')
     +p('<b>Almost every exercise</b> gets an optional <b>RPE</b> rating (1-10, same scale as the session difficulty rating below), just under the set table - one per exercise, rating how hard it felt overall. Lifts, loaded lunges, treadmill intervals and easy runs all have one, so you can record that a session felt easy even when the pace looked fast; only the free-text warm-up and cool-down rows go without. Blank is fine if you don\'t use it; it shows in History next to the exercise name.')
     +p('Exercises grouped as a <b>superset/circuit</b> (set up in Edit Program) show together in a bordered block - log each one exactly as normal, there\'s no special entry mode, it\'s just a visual grouping so you can see what pairs with what.')
     +p('<b>Machine taken? + Add exercise</b> (the dashed row under the last exercise) covers the gym being busy, a niggle, or just fancying something else - it logs exactly like a normal exercise but shows a dashed <b>Today only</b> card, and your <b>program is untouched</b>. Tap the <b>&#10005;</b> on the card to drop it again. When you save, the popup offers to <b>add it to the program</b> if you want to keep it.')
     +p('<b>Your entry is kept safe.</b> What you\'ve typed is stored on the device as you go, so nothing is lost by leaving the app, switching person, a sync landing mid-set, or your phone dropping the page and reloading it - come back and the sets (and the running timer) are still there. It\'s cleared once you save the session, tap <b>Clear</b>, or leave it more than about 12 hours.'));

  h+=card('3 &middot; Time it, rate it, save',
      p('The <b>timer</b> at the top starts when you begin entering (or tap Start), and is saved with the session; Pause/Reset as needed. While it runs, the small line above <b>Logging</b> shows the workout time, so you can see it however far down you\'ve scrolled.')
     +p('<b>Rest</b> is a second, separate stopwatch: tick a set\'s <b>&#10003;</b> and a bar in your colour appears at the foot of the screen, counting how long you\'ve been resting. Any tick restarts it, so it always reads <i>since the last set you finished</i>, wherever you\'ve scrolled to. Unticking a set or tapping it dismisses it. It counts towards the exercise\'s rest: the one set on it in Program (shown next to its target, e.g. "rest 2:30"), or else <b>3:00</b> for a big lift (squat, deadlift, bench, presses, rows, pull-ups) and <b>1:30</b> for anything else. The bar reads <b>1:12 / 2:30</b>, a <b>border fills round it</b> as the rest goes on, and it turns <b>gold</b> when the time is up - with a short buzz on Android - but it keeps counting rather than stopping. It is a glance between sets, not a record, so it never reaches your history, the other phone or your coach. It stays on this phone though: if the phone closes the app while you are away, the rest is still counting from when you ticked the set when you come back.')
     +p('A thin bar just above the tabs counts the <b>sets done</b> by whoever is selected against the sets on the form (<b>9 / 18 sets</b>), filling in as you tick. Warm-up sets count in neither number. An exercise with every work set ticked gets a <b>border in your colour</b>. Once you have timed this session before, a second bar under it shows the <b>workout time</b> against how long the session usually takes you (the average of your last three), and turns gold if you go over. Each exercise also saves how long it took, from its first tick to its last.')
     +p('The <b>screen stays on</b> while the Session tab is showing, so the phone does not lock between sets. On iPhone this needs iOS 18.4 or later.')
     +p('An exercise <b>recorded by time</b> (a plank, a dead hang) has a <b>Kg</b> box and a <b>Time (s)</b> box, with a <b>stopwatch</b> beside the time. Tap it to start and again to stop. The <b>grace</b> set on the exercise is a lead-in: it shows as a minus count first and is not part of the hold. It counts up, or down from the hold target and on past 0, whichever the exercise is set to. If the exercise says so, stopping fills in the time and ticks the set. Stopping never starts the rest timer. Each person has their own stopwatch, which and keeps running while the other logs. Timed holds add nothing to volume. A hold <b>PR</b> is your longest hold at the same weight, and no weight counts as 0 kg.')
     +p('<b>You each get your own.</b> If you\'re both training off one phone, both rests run at the same time and the bar shows whichever of you is selected at the top - swapping to your partner between sets never disturbs yours, and it\'s still counting correctly when you swap back. Same for the workout timer, your entries and anything you added for today: everything on this screen belongs to the person whose name is lit.')
     +p('Tap a <b>difficulty</b> 1-10 and add any <b>notes</b>. Hit <b>Save session</b>: you get total volume (weight x reps sets only, so runs, ergs and timed holds add nothing, with a fun comparison), any <b>PRs</b>, and a <b>muscle map</b> of what you worked. Guidance for next time comes from your <b>🧠 Coach</b> notes rather than an auto-generated plan.'));

  h+=card('4 &middot; Cardio &amp; running',
      p('On a <b>cardio day</b> the easiest thing is to just <b>log &amp; save</b> - a banner reminds you. If you wear your <b>Garmin</b>, the run\'s distance, per-km <b>splits</b>, pace and ♥ HR fill in automatically once it syncs, and it shows a <b>🏃 Last run</b> summary to beat. Prefer to enter it yourself? Type the splits (pace is computed for you) or import a file.')
     +p('<b>A run gets a row per rep or per km</b> when it\'s prescribed that way - <i>6 x 400m</i> draws six rows, a 5km easy run draws five - so you can fill each one in as you go and see a rep fading while you\'re still on the treadmill. <b>Leaving them blank is fine and is the point</b>: empty rows are dropped when you save, and the Garmin sync then fills the real splits in exactly as it always has. Type into them only when you\'re running <b>without the watch</b>, and use <b>+ set</b> if you need another row.')
     +p('<b>Interval / speed sessions</b> work slightly differently: you type your own <b>hard and easy paces</b>, and Garmin adds only what it alone measures - <b>♥ HR, heart-rate zones and calories</b> - without overwriting anything you entered. That works because the exercise is ticked <b>Garmin records this</b> in Edit Program (real distance+time runs are detected automatically; tick it for cardio logged as paces instead). These hard efforts are also the most valuable data for your <b>🏁 Estimated 5k</b>.')
     +p('<b>Should you tick the run\'s box?</b> Up to you - on a run it fills nothing in (the auto-fill only applies to lifting), so what gets saved is otherwise the same either way. Ticks <i>are</i> saved now and feed the done bar on your weekly muscle card, so tick it if you want the run counted there. What actually matters is leaving the run\'s row <b>empty</b>: anything typed there counts as your own data and Garmin won\'t overwrite it, so the splits won\'t come through.')
     +p('On a running exercise, <b>Import run</b> (TCX/GPX) pulls a run exported from Garmin or Strava straight into the splits - export the file on your laptop, then import.')
     +p('<b>Garmin auto-link:</b> when you save a cardio session it\'s tagged <i>awaiting run…</i>; the Garmin sync on the laptop then finds that day\'s run and adds the extra info - <b>heart rate, cadence, elevation, calories, moving time, training effect</b>, and per-km splits if you left them blank - shown as a <b>Garmin</b> line in History. It never overwrites what you typed. (Set up in <code>mcp-garmin</code>; needs the laptop.)')
     +p('On an <b>interval</b> session it also works out the <b>reps you actually did</b> - "6 × 1:10 hard, 1:50 easy between", plus how far your heart rate <b>drifted</b> from the first rep to the last and how many beats it <b>recovered</b> between them. Garmin\'s own laps can\'t show this (a treadmill laps every 1 km, so several reps and their recoveries end up inside one lap). It means your coach can see whether the session you were set is the session you did - including when you had to cut one short. The full rep-by-rep breakdown is in <b>Progress ▸ Run</b>; the speeds <b>you</b> typed stay the record for speed, and a rep\'s speed on the watch is its average, so it reads a shade under the belt setting.'));

  h+=card('5 &middot; History, Progress &amp; Records',
      p('<b>History</b> opens with a <b>This week</b> summary for the selected person - total volume, session count, a square for each day (filled when you saved a session that day, outlined for today) and the last eight weeks\' volume as bars, this week in your colour - then lists every saved session (newest first). Switch between <b>Everyone</b> and each person at the top, and <b>tap a session</b> to fold its full detail open; a gold <b>PR</b> badge marks a session with a best in it, and each exercise that set one. <b>Runs</b> show their <b>distance, time, pace and ♥ heart rate</b> right on the row, and open to a <b>splits table</b> (each lap\'s pace and HR, with a totals line) plus the <b>Garmin</b> extras (cadence, elevation, calories, training effect, VO₂).')
     +p('<b>Your own notes can be added or changed after the event.</b> Tap a session open and tap <b>Add a note</b> (or <b>Edit note</b> if there\'s one already) - so remembering something on the drive home, or the day after, isn\'t too late. It saves as soon as you tap away and syncs straight away with it, so the note reaches the other phone and your coach without waiting for anything else to trigger a sync - it\'s the same note the coach reads.')
     +p('<b>Edit sets</b> sits beside the note button in a session\'s open detail. It opens the saved session so you can fix what you typed: change a weight, rep or time, remove a set with the &times;, add a set with <b>+ set</b>, tap a set number to mark it as a warm-up (it shows W), and change an exercise\'s <b>RPE</b>, the session <b>difficulty</b> and the note. An exercise left with no sets is dropped from the session, except a run, which stays. Saving checks your <b>records</b> again for every later session of the exercises you changed: raise an early weight and a later PR it now beats goes, lower one and the next session can get the PR. A message says which sessions gained or lost one. The date and the session stay as they were.')
     +p('<b>Undo edit</b> appears on the card of your newest edit and takes it back, records included. It keeps your last five edits and note changes for 14 days, newest first, on this phone only. A note change shows <b>Undo note</b> instead. If the session has changed since, for example when the watch added a run, it asks before putting the old sets back. A run whose rows came from the watch is marked as edited by you, so a later watch sync does not replace them.')
     +p('<b>Delete session</b> sits at the bottom of a session\'s open detail (so it can\'t be hit while scrolling) and removes it on both phones. It syncs the deletion rather than just hiding the session here, so the other phone can\'t bring it back the next time it syncs - handy if the same session got saved twice. Both phones need to be on this version or later for it to stick.')
     +p('<b>Progress</b> is split at the top. <b>Lifts</b> charts your top set (or estimated 1RM) for any exercise over time with both people on one graph, with the selected person\'s latest number and how far it has moved since their first big above it. The exercise and metric you pick stay put when you swap person or visit another tab. Underneath, the selected person\'s <b>Records</b> - best weight × reps, estimated 1RM and how long ago, with bests from the last two weeks picked out in gold. <b>Body</b> is your goals, bodyweight and its trend - see section 6. <b>Food</b> shows the meals logged in the Home Hub: today\'s calories and protein against your daily targets, and fibre (a dash until a meal has it), with each meal listed with how much you had, in grams or ml for a drink (<i>est.</i> marks macros that are an estimate), the last 14 days as a chart, and yesterday and the day before, which you can tap open. Set the targets in the gear menu. Meals are added, fixed and deleted in the hub, not here. Home shows today\'s totals too. <b>Time</b> charts how long your sessions actually take, both of you on one graph; pick a single session to see just that one, with its average, your last one measured against that average, and your longest. It only appears once something has been timed, and only timed sessions are plotted - leaving the timer off just leaves a gap.')
     +p('<b>Run</b> appears once you\'ve logged any running. It has your <b>estimated 5k</b>, a <b>trend chart</b> and every running session in a list. The trend picker starts on <b>best pace</b> and adds a metric for each thing your watch records - average HR, <b>efficiency</b> (how much pace each heartbeat buys), <b>cardiac drift</b> (how far your HR climbed from the first rep to the last at the same speed), <b>drift across one effort</b> (the same thing measured inside a single sustained run like a time trial, first half against second, which is the only way a run with no reps can show it), <b>HR recovery</b> (how many beats it drops between reps), <b>rep consistency</b>, cadence, stride length, ground contact, power, training load, and the <b>effort you told the watch</b> afterwards. Anything your watch doesn\'t measure simply isn\'t offered, and pace works even if you type your runs in by hand.')
     +p('Each session in that list expands to the <b>reps as you actually ran them</b> - every rep\'s distance, time, pace, average and max heart rate, and the recovery that followed it, including how far your heart rate fell. That comes from the watch\'s own run/walk detection, which sees individual reps that per-kilometre splits can\'t (a treadmill logs a lap every km, so several reps land inside one). Each rep\'s <b>speed is its average</b>, so it reads a little under the belt setting - what you typed stays the record.')
     +p('<b>Flex</b> appears once you\'ve logged a mobility test, and reads as a <b>ladder</b>: every test you\'ve measured, where it is now, and how far it has moved since the first time you measured it. The idea is that one thing is <b>limiting</b> a position - an ankle, a hamstring, the ability to tilt your pelvis - and that the limiting one is the only thing worth training. So the table is there to make your <b>lowest rung</b> findable, not to admire the high ones. Which rung is lowest is a judgement, not a number - centimetres on one test don\'t compare with another - so it is <b>your coach\'s call</b>, made from the assessment: once the coach has set it, that test carries a gold <b>LOWEST RUNG</b> tag naming the skill it is holding back (one per skill, so a split and a squat can each have their own), with the coach\'s reason under the table. Until then there is no tag. Tests are measured in <b>centimetres</b>, so they stay out of Lifts, out of your records and out of session volume. Most are a gap you want to <b>close</b>; the ones marked <b>higher is better</b> (ankle range, active leg raise) improve by growing. A test you do on both sides reports the <b>worse side</b>, since that is the one holding the movement back. Pick any test underneath to chart it for both of you over time.')
     +p('The <b>Mobility assessment</b> session in Program is what fills it. It is a set of measurements rather than a workout - a tape measure, a wall and a flat floor - and each test\'s 🔧 <b>setup</b> line says exactly how to set it up and what it is telling you. Measure <b>cold</b>, before training: stretching buys you a few centimetres that wear off within hours, so warming up first measures the warm-up rather than your flexibility. Same conditions, same landmark, no forcing - a number you had to fight for won\'t repeat next time.'));

  h+=card('6 &middot; Body, goals &amp; bodyweight',
      p('<b>Body lives inside Progress</b>, on the <b>Body</b> half of the toggle at the top of that tab (<b>Lifts</b> is the other). It tracks each person\'s bodyweight over time with a trend chart. Add a weight by hand, or <b>Import from scale (CSV)</b> a file exported from your scale app (e.g. 1byone Health) - it finds the date and weight columns automatically.')
     +p('A weigh-in is dated by the <b>calendar day you took it</b>, in your phone\'s own time, so a weight taken at 00:30 belongs to the new day. The Date box defaults to today; change it to backdate. One entry per person per day: saving again for the same day replaces it. If the same day is changed on two devices (or by the Home Hub) before they sync, the <b>most recent edit wins</b>. <b>Delete</b> also carries across: a deleted weigh-in stays deleted on every phone and won\'t be brought back by a sync, but you can still weigh in again for that day afterwards.')
     +p('Set your <b>goals</b> in the gear menu; they show at the top of the Body pane and travel with your data, so a coach (or Claude) can see what you\'re working toward.')
     +p('<b>Measurements</b> sit under the weigh-in box: take them every 4 weeks, in the morning before food, relaxed, with the tape level and snug. Tap <b>Add measurements</b>, fill in any of neck, shoulders, chest, waist, hips and both sides of the upper arm, forearm, thigh and calf, and save. Last time\'s numbers show faded in each box. The chart shows one site at a time, left and right together. Home shows <b>Measurements due</b> once 4 weeks have passed.')
     +p('<b>Importing onto a different name:</b> when you pick a file, the Import box lists everyone in it and lets you send each one to whichever account you like - or leave them out. Because everything is stored against a person\'s <b>name</b>, this is how you rescue history after a rename or move an old account\'s sessions onto a new one; the names do not have to match.')
     +p('For AI coaching, the <b>Coach brief</b> button in Settings (under the <b>Garmin and coach</b> switch) bundles the selected person\'s goals, PRs, bodyweight, the last 7 days of food and recent sessions into a summary you can paste into Claude (or drop into Obsidian).')
     +p('When a coach sends you notes, they show as outlined <b>Coach</b> cards on <b>Home</b> and at the top of the <b>Log</b> tab: a note for <b>today’s session</b>, an optional <b>general</b> note, and a <b>🧠 Coach</b> cue with a next step on each exercise. Your coach keeps its own record of everything it has told you before, so each week\'s advice builds on the last rather than starting fresh - but that record is the coach\'s working memory, not something to read on a phone, so it is kept out of the app and off your device entirely. What you see here is the advice that is <b>current</b>. Tap <b>Sync now</b> to pull the latest coaching.')
     +p('A coach can also <b>rewrite a session\'s 🔥 warm-up / 🧊 cool-down notes</b> - to work around an injury or a niggle, say. Unlike the coach cards above, those notes belong to the <b>session</b> rather than to you, so a change lands for <b>both</b> of you and should name whoever it\'s meant for. It arrives on your next <b>Sync now</b>, and never mid-workout: a sync while you have a session part-typed leaves the program alone until you\'ve saved. You can always edit the notes back yourself on the <b>Program</b> tab.')
     +p('<b>Your run session is your coach\'s to write.</b> You each have <b>your own</b> - <b>Run: &lt;name&gt;</b> - and you only ever see yours, on the calendar and in the session picker, so there is nothing to choose between on a Wednesday. Your coach re-prescribes it from your data each week and is <b>not tied to one format</b>: reps, tempo, hills, a straight easy run, run-walk, whatever the last few runs say you need. The reason for this week\'s version shows as the &#129504; Coach note on the session. <b>Cardio: Endurance + Core</b> is kept as a <b>backup</b> you can pick any day you want a plain easy run.')
     +p('<b>&#9889; Next cardio</b> is the one coach card that does more than tell you something: where two sessions still share a day, your coach can <b>assign</b> which one is next and what to do in it, and the app <b>opens that one</b> instead of guessing. It\'s <b>per person</b>. Once you\'ve logged a cardio session the card goes quiet and marks itself <b>done</b>, and the app falls back to opening whichever of them you did <b>least recently</b>. If the session it names gets <b>renamed or removed</b>, the card disappears rather than advertising a session you can no longer open. You can always pick another session from the list; it\'s a default, not a lock.')
     +p('<b>&#129496; A one-week swap.</b> Your coach can also put a different session on a single weekday, just for that week - the <b>Mobility assessment</b> is what this was built for. It has <b>no day of its own</b>, so it never turns up unasked; when a re-test is due your coach puts it on the Wednesday in place of your usual mobility session, and a card tells you why. It\'s <b>per person</b>, so one of you can re-test without disturbing the other. Log that session and the swap is <b>spent</b> - the day goes back to normal on its own, with nothing to undo.')
     +p('<b>&#128681; What\'s holding this back</b> shows on a session when you\'ve told your coach what\'s limiting it - "haven\'t found my top working speed yet", "Zone 2 is a walk for me, not a run". It\'s in <b>your</b> words, kept apart from the coach\'s own read of your numbers, and it\'s the first thing the coach checks - because two people can produce the same heart-rate trace for completely opposite reasons.'));

  h+=card('7 &middot; Edit the program',
      p('<b>The week is a table.</b> Monday to Sunday run down the page with the sessions on each day, and the sessions with no day under <b>Optional</b>. A <b>star</b> marks the session a day opens when several share it, <b>+Sun</b> says it is also on another day, and a speech-bubble badge says a change is waiting. Tap a <b>session</b> to open it, or tap a <b>day</b> (the row of days above the table, or the day name) to see every session on that day as cards. The <b>program box</b> at the top switches between programs.')
     +p('If a coach proposes a change to your program - "bench press: 4 sets to 3" - a badge with the number waiting appears beside the program box, the exercise shows the suggestion under it, and the session shows <b>changes waiting</b>. Tap the badge to open <b>Changes waiting</b>: the coach\'s changes (<b>Approve</b>) and changes other people sent to your program (<b>Accept</b>) are in one list. <b>Tick</b> the ones you want, then <b>Apply</b> or <b>Decline</b> them together. Nothing happens until you do. Applying makes the change and syncs it to both phones; <b>Decline</b> turns it down and the coach can see you said no, so it won\'t come back. A proposal to <b>remove</b> an exercise is marked in red - your past logs of it are kept either way, removing it only stops it being prescribed.')
     +p('<b>It also finds you.</b> Open a session that has a change waiting and it asks you there, rather than sitting in this tab unnoticed - decide it on the spot, or tap <b>Later</b> and it stays here, and asks again the next time you open that session. It won\'t ask at all once you\'ve started entering numbers: adding or removing an exercise shuffles the list under a half-filled form, so mid-session it just tells you what\'s waiting and leaves it until you\'ve saved.')
     +p('<b>You don\'t have to go looking.</b> While anything is waiting, the <b>Program</b> tab is outlined, and each session with a change waiting shows a badge in the week table and a <b>ring</b> on its day.')
     +p('<b>Edit Program</b> lets you add / edit / reorder / remove exercises In a session, <b>drag the handle</b> at the left of an exercise to reorder it. Tap an exercise to open its <b>sheet</b>: the name, <b>-</b> and <b>+</b> for sets, rest and reps, the <b>progression step</b>, a warm-up note, your machine settings, a <b>Superset with the next exercise</b> switch and <b>Remove</b> (tap twice). The up and down arrows in the sheet move it too. <b>More settings</b> holds the columns, <b>Recorded by time</b>, what you are lifting, the <b>Levels</b> (one per line, easiest first, for a bodyweight move that gets harder by changing it), <b>Garmin records this</b>, your own progression switch and the muscles. Pick a name from the <b>suggestions list</b> to avoid duplicate spellings (start typing to search - it\'s pre-loaded with common exercises even on a brand-new account, plus anything you\'ve already used - or just type a new one). <b>Progression step</b> is the kg added at the top of the rep range for this exercise. Leave it blank and the app uses a <b>Step:</b> line in the session notes, or works it out. For a lift, set the <b>Sets</b>, the <b>Reps</b> range (two boxes - put the same number in both for a fixed count like 5), an optional <b>extra</b> such as "each leg", and a suggested <b>Rest</b> (e.g. 2:30) - the target ("3x8-12 each leg") is built from them, so it always matches the number of rows. Anything that isn\'t weight + reps keeps a free-text target. Then a <b>warm-up</b> (a <b>%</b> is best - it scales to each person\'s own last top set; a fixed weight is the same for both of you), and <b>setup notes</b> (seat height, pins - editable straight from the log form too). Use the <b>Lifting</b> / <b>Running</b> / <b>Timed</b> presets for the column labels, or add a 3rd column. Tick <b>Recorded by time</b> for a hold: it sets the columns to kg + seconds and lets you set the <b>hold target</b>, a <b>grace</b> lead-in (0 by default), whether the stopwatch <b>counts down</b>, and whether <b>stopping fills in the time and ticks the set</b>.')
     +p('<b>Add session</b> (under the week table) creates a brand-new workout day. It opens straight away so you can name it and tick its <b>Days</b>. A blank account starts with no sessions at all, so this is the first thing to do there. <b>Days</b> takes any number of weekdays, so Mobility can be on Wednesday and Sunday. Where several sessions share a day, <b>Auto-pick on &lt;day&gt;</b> says which one the calendar opens. Without it the app opens the lift before its cardio, then alternates. <b>For</b> sets who the session is for: <b>Both</b>, or one of you only, and then only that person is offered it on the Session tab. The <b>&#8943;</b> menu renames, shares or deletes the session, <b>Notes</b> holds the warm-up, cool-down, watch workout, treadmill program, recording and cardio switch, and <b>Copy</b> sends it to another person.')
     +p('A session can belong to <b>one person</b>, shown here as <i>&lt;name&gt; only</i> under its name. The run sessions work that way, because the two of you are limited by opposite things and get different prescriptions. An owned session is hidden from the other person\'s <b>Session picker</b> and calendar, so nobody has to pick past a session that isn\'t theirs - but <b>both of you still see and can edit every session here</b>, on this tab. Sessions with no owner, which is all the rest, behave exactly as they always have.')
     +p('Leave a session with <b>no days</b> and it is <b>Optional</b>: it stops being part of the week. The calendar never opens it for you, Home never calls it today\'s session, and it sits under Optional in the week table waiting to be picked. That\'s for the extra you do <i>if you fancy it</i> - a weekend run, a spare mobility session - without it turning into something you\'ve skipped. Because an optional session can be weeks apart, its log opens with a <b>&#128197; Last time</b> card - when you last did it, what you did, and the note you left - so you\'re not trying to remember.')
     +p('<b>Watch workout</b> is the session built once on Garmin Connect and sent to the watch, so it counts the reps and holds the heart-rate band for you outdoors - the same job the belt program does inside, and it laps itself at every step change. <b>&#127899;&#65039; Treadmill program</b> is the indoor fallback: the session written out as numbered time-and-speed blocks to key into the machine before you start, so the belt runs the session and there is nothing to adjust mid-run. Like the recording note it sits above the warm-up, folded up, and is its own field - so a single speed can be corrected without re-sending everything else.')
     +p('<b>Recording</b> is a separate note for sessions you record on a <b>Garmin</b> - when to start the activity, where to press lap, when to end, and what to report back. It sits <b>above the warm-up</b> on the Session tab and starts <b>folded up</b>, so it never buries the warm-up; tap it to read it. It is kept apart from the warm-up so a coach can rewrite the recording plan when a session\'s structure changes without touching your mobility work.')
     +p('<b>Warm-up / cool-down</b> on a session holds free-text notes for what you do either side of the exercises - "3 min cross-trainer, then shoulder mobility", or which stretches you finish on. They show as their own cards at the top and bottom of that session\'s log, in the order you actually do them, and travel with a shared session. Leave either blank and nothing appears.')
     +p('<b>What are you lifting?</b> tells the app what the number in the first column actually means, for pull-ups, dips, press-ups and assisted machines. <b>Your bodyweight, plus any added weight</b> scores you as your own weight plus whatever you type (0 or blank = just you); <b>minus the machine\'s help</b> subtracts the assistance instead, so <b>less help counts as a better set</b> - which is the way round it should always have been. It only changes the <b>maths</b> (volume, PRs, estimated 1RM, PR badges) - you type the same number as always, and the column gets renamed <i>Added</i> or <i>Assist</i> so it\'s unambiguous. The <b>% of bodyweight</b> box is how much of you the movement really lifts (pull-up or dip 100, press-up about 65), so a set of press-ups doesn\'t swamp your volume.')
     +p('Your <b>bodyweight on the day of that session</b> is used, so old sessions keep the numbers you earned at the time. Weigh in on the Body tab to keep it honest - with no weigh-ins at all it falls back to the figure in Settings. Turning the setting on re-scores that exercise\'s <b>records and PRs</b> straight away (they\'re worked out live); volume is worked out from your sets each time, so past sessions are re-scored too. Went from assisted to unassisted to weighted on the same movement? Use <b>bodyweight + added</b> and type the assistance as a negative number, or keep them as two exercises.')
     +p('<b>Works</b> shows which muscles an exercise counts toward on the heatmap and in What the week trains. When the app recognises the name, the name decides and the tags are not used. Tags only count for a name it can\'t read, each tagged muscle a full set - handy for oddly-named exercises.')
     +p('<b>Share</b> on a session sends its exercise list (no personal numbers) through your phone\'s share sheet - useful if someone else you know is using their own copy of the app. They paste the code back in via <b>Import shared session</b> at the bottom of this tab to add it as a new session on their program.')
     +p('A <b>superset</b> is set with the <b>Superset with the next exercise</b> switch in an exercise\'s sheet. The two are moved next to each other and shown with a coloured bar down the side, on both this tab and the Session tab. Switching it off splits them back into standalone exercises. Moving a grouped exercise up or down moves the whole block together. Each exercise inside still logs completely separately.')
     +p('<b>One program each.</b> The people the tracker started with train one shared plan, so an edit by any of them applies at once. Anyone else on the device has a program of their own. The <b>program box</b> at the top of Program lists every program. Pick one that is yours and your edits apply straight away. Pick someone else\'s and nothing changes for them yet: your edits stay in a copy, and <b>Send to</b> at the foot of the page offers them to the people on that program. They see it in <b>Changes waiting</b> on Program (and as an <b>Accept</b> and <b>Decline</b> card on Home), which says, session by session, what would change. <b>Accept</b> applies it. If the program changed since you opened it, only the sessions nobody has touched since are applied and the rest are left as they were. While you edit a copy and the program changes under you, Program says so and asks whether to <b>Reload</b> it or <b>Keep mine</b>. <b>Withdraw</b> takes back a change that is still waiting. <b>Copy</b> on a session sends a copy of it to another person\'s program the same way. Edits in a copy are lost if you close the app before you tap Send.')
     +p('Program edits only affect future logging; past history is untouched. <b>Clear program</b> (gear menu, Admin tab) empties the Program tab so you can start again from scratch - there is no built-in default plan to go back to. It <b>downloads a backup file first</b> and then asks you to type RESET, because it can\'t be undone and, if you use cloud sync, it empties the program on <b>both phones</b>. Your logged history, bodyweights and coaching notes are never touched by it.'));

  h+=card('8 &middot; Your data, backups &amp; sync',
      p('Everything saves <b>on this device</b>. Gear menu &rarr; <b>Admin</b> &rarr; <b>Export</b> saves a file with everything; <b>Import / merge</b> on another device adds it in, merged by unique ID so nothing duplicates.')
     +p('<b>Cloud sync (GitHub)</b> is optional and free: set a private repo + access token in the gear menu (Admin tab) once. After that it syncs <b>automatically</b> - when you open the app and after every save - so both of you stay up to date and your coach sees new sessions without you doing anything. (<b>Sync now</b> is still there for a manual pull.) It doubles as an off-device <b>backup</b>; the token is stored only on this device and never included in exports.')
     +p('<b>Programs sync too.</b> Each program is saved to the store, so an edit in <b>Program</b> - a new exercise, a warm-up note, a reorder - goes up straight away and lands on the other phone next time it syncs. The most recent edit to a program wins, so nothing you change gets replaced by an older copy, and it never swaps the plan over <b>mid-workout</b>: if you\'ve got sets typed in, it waits until you\'ve saved. Devices without cloud sync set up keep their own program entirely.')
     +p('It\'s an installable app: open in your phone browser and <b>Add to Home Screen</b>, then always open it from that icon. It works <b>offline</b>.')
     +p('<b>Reinstalling or a new phone.</b> Removing the home-screen app wipes its data on the phone, so tap <b>Sync now</b> first. Then open the site, <b>Add to Home Screen</b>, and do every step from that new icon (on iPhone it keeps separate storage from the browser tab). Create <b>both</b> accounts with exactly the same names, since history is matched by name. In the gear menu (Admin tab) set up <b>Cloud sync</b> with the same repo and file path and a token (a new one for the data repo, Contents read and write, if the old one went with the app), then <b>Sync now</b>: sessions, program and coaching come back. No sync? Export from the other phone and <b>Import / merge</b> it here with <b>Also replace program &amp; names</b> ticked.')
     +p('Gear menu &rarr; <b>What\'s not set up yet</b> lists anything that needs laptop-side setup (cloud sync, Garmin auto-import, AI coaching) and what it takes - none of it is tied to a particular account, so any account can get the same thing the same way.'));

  h+=card('9 &middot; Settings, switches &amp; the family PIN',
      p('<b>Profile</b> is yours. Under <b>What you use</b> are four switches, set for each person on their own, so the two of you can differ. Tap the <b>i</b> beside a switch to read what it does. A switch only hides things: nothing is deleted, and turning it back on brings it all back.')
     +p('<b>Progression targets</b> shows the weight and reps to aim for in each set. <b>Food and calories</b> shows the Food pane and today\'s food on Home, and the calorie and protein targets under it. The Home Hub sets those targets every Monday from your weight trend and the food days you marked done. An edit here lasts until its next Monday update. <b>Tape and body measures</b> shows bodyweight, weigh-ins, the scale import, the four-weekly tape measurements and the Measurements due card. Your goals stay either way, and your bodyweight is still used for bodyweight exercises. <b>Garmin and coach</b> shows watch data (heart rate on runs, sleep, heart rate zones, the 5k estimate, <b>Import run</b>) and everything your coach writes: notes, targets, questions, the week review note and a one-week session swap. The <b>Coach brief</b> button sits under it. Turn it off if you don\'t use a watch or a coach: the coach then writes nothing for you.')
     +p('<b>Admin</b> holds export and import, cloud sync, the accounts on this device with what each has switched off, the sessions that belong to one person only (read only), <b>Clear program</b>, <b>Delete this account</b> and the PIN. Settings always opens on Profile.')
     +p('<b>The family PIN</b> keeps Admin away from slips and small hands. The first time anyone opens Admin it asks you to <b>set a PIN</b>: 4 to 6 digits, typed twice. After that Admin asks for it each time you open Settings, and stays open until you close Settings. <b>Change the PIN</b> is at the bottom of Admin and asks for the old one first. The PIN is shared by everyone and syncs to every phone: the newest change wins, and a phone that syncs for the first time takes the PIN already in the store. It is a light lock, not strong security.')
     +p('<b>Forgotten PIN.</b> Open <b>data.json</b> in the data repo on GitHub and set <b>"adminPin": {"updatedAt": 1793700000000}</b> with no hash. Use the current time in milliseconds (13 digits) instead of that number, so it is newer than the PIN it replaces. The next sync on each phone clears the old PIN and Admin asks for a new one.'));
  h+=card('10 &middot; Family storage',
      p('<b>Family storage</b> is the shared place the whole family saves to, instead of GitHub. Open the gear, then <b>Admin</b>, then <b>Family storage</b>, and type the project address, the key, the family email and the password you were given. Tap <b>Connect</b>: the button says <i>Signing in...</i> and a line right under it says what happened, in red when something is wrong (for example which field is not right, or that the storage could not be reached). The password is not kept on the phone.')
     +p('<b>What happens on the first sign-in.</b> The app copies everything on this phone up, for every account on it, and shows how far it has got. Then it reads it all back and checks it matches. Only when it does, this phone switches over. If anything differs, the phone stays on GitHub and the screen lists what differed, so you can tap Connect again. <b>Nothing on the phone is ever deleted.</b> If another phone already holds the same accounts, the two merge by the newest edit and nothing is doubled.')
     +p('<b>After that it is automatic.</b> A save is stored on the phone first, then sent a moment later, when the phone is back online, when you return to the app and every 30 seconds. Only what changed is fetched, so opening the app is quick. The line in Admin says when it last synced. <b>Sync now</b> is there for a manual go.')
     +p('<b>The session you are typing</b> is shared too. Start a session on one phone and the other phone shows it within seconds. If you have typed in that form in the last 10 seconds, the other phone does not replace it: a small <b>Updated on another phone - load?</b> bar appears and you choose. Each person keeps their own form, so two people on one phone never mix. Saving the session clears it everywhere, and a form older than 12 hours is ignored.')
     +p('<b>Offline.</b> Everything still works with no signal. Edits wait on the phone and go as soon as it is back online. The Admin line says <b>Offline</b> meanwhile.')
     +p('<b>Programs.</b> When you save your program, the app checks nobody saved it first. If they did, a <b>Changed since you opened it</b> card offers <b>Reload</b> (take their version) or <b>Keep mine</b> (save yours on top).')
     +p('<b>Signed out.</b> If the phone is asked to sign in again, the Admin line says so and <b>Sign in again</b> appears. <b>Disconnect</b> returns this phone to GitHub sync. It keeps the project address and key, so connecting again only needs the password.')
     +p('<b>Adding a family phone.</b> There are three ways. All of them start on a phone that is already connected: open Admin, then Family storage, and tap <b>Show setup code</b>. Type the family password. The phone shows a short code such as <b>K7P-4QX</b> with a 10-minute countdown and a <b>Cancel code</b> button, and below it a square QR code for 60 seconds with a <b>Hide</b> button and the same QR code as text with a <b>Copy</b> button.')
     +p('<b>1. Scan the QR code.</b> On the new phone, scan the square with the camera and open the link. The app fills in Family storage and connects. <b>2. Paste the code.</b> If the app is on the Home Screen, the scan opens the browser instead of the app: copy the link, open the app, and paste it into <b>Paste a setup code</b> under <b>Connection</b>, then tap <b>Use code</b>. You can paste the whole link or just the code after the <b>#</b>. <b>3. Type the short code.</b> On the new phone open Admin, then Family storage, then <b>Connection</b>, type the short code into <b>Type a pairing code</b> (with or without the dash, in capitals or not) and tap <b>Pair</b>. The new phone needs the project address and key in the boxes under it, which fill themselves in when the app has them. If the box says the code is wrong or has run out, check it on the other phone: a code works once, for 10 minutes, and the storage allows 10 tries a minute in total.')
     +p('Do this in person only. Never send a code or take a screenshot of it. Tap <b>Hide</b> when the other phone is connected. If a code ever leaks, change the family password in Supabase (Authentication, then Users) and add each phone again.')
     +p('<b>Keep the setup code private.</b> It holds the family password. Scan it in person. Never take a screenshot of it and never send it in a message. The password is typed each time and is not kept on either phone, and the part after the <b>#</b> never goes to the web server. If a code leaks, change the family password in Supabase (Authentication, then Users) and set up each phone again with a new code.'));
  h+=card('Quick tips',
      p('&bull; Beat the <b>Last</b> numbers - even one extra rep counts.')
     +p('&bull; Tick sets as you go to catch PRs live and auto-fill reps.')
     +p('&bull; No cloud sync? Export regularly as a backup, and to keep both of you in sync. With sync on, that\'s already handled - every save pushes a full copy off-device.')
     +p('&bull; Spotted a bug or have an idea? Jot it in the gear menu under <b>Improve the app</b> - it syncs to the dev backlog so it isn\'t forgotten.')
     +p('&bull; Your <b>🧠 coach can suggest app changes too</b>, when it notices something the tracker should do differently. Those arrive in the same <b>Improve the app</b> list marked <b>🧠 Coach</b>, with the reason it thinks so, and they sit there <b>waiting for you</b>: tap <b>✓</b> to approve and send it to the dev chat, or <b>✕</b> to decline. Nothing the coach suggests gets built without you approving it first, and declining one means it won\'t be raised again.'));

  document.getElementById("view").innerHTML=h;
  document.getElementById("guideBack").onclick=()=>switchTab(guideFrom||"home");
}

const VOL_REFS=[
  {n:"house cats",w:4.5,e:"🐱"},
  {n:"bulldogs",w:25,e:"🐶"},
  {n:"baby elephants",w:110,e:"🐘"},
  {n:"grizzly bears",w:360,e:"🐻"},
  {n:"grand pianos",w:480,e:"🎹"},
  {n:"horses",w:550,e:"🐴"},
  {n:"dairy cows",w:750,e:"🐄"},
  {n:"compact cars",w:1300,e:"🚗"},
  {n:"hippos",w:1500,e:"🦛"},
  {n:"rhinos",w:2300,e:"🦏"},
  {n:"African elephants",w:6000,e:"🐘"},
  {n:"T. rexes",w:8000,e:"🦖"},
  {n:"London buses",w:12000,e:"🚌"},
  {n:"whale sharks",w:19000,e:"🐋"}
];
function volCompare(total){
  var refs=VOL_REFS.slice().sort(function(a,b){return a.w-b.w;});
  var pick=refs[0];
  for(var i=0;i<refs.length;i++){ if(total/refs[i].w>=1.2) pick=refs[i]; }
  var count=total/pick.w;
  var cstr = count>=10? String(Math.round(count)) : String(Math.round(count*10)/10);
  return {text:"about "+cstr+" "+pick.n, emoji:pick.e};
}
function lerp(a,b,t){return Math.round(a+(b-a)*t);}
function muscleColor(c,max){
  if(!c||!max) return ""; // unworked: clear inline fill, fall back to CSS --musc-base
  // Neutral intensity heat ramp (warm amber -> hot red as the set count rises).
  // Person-independent on purpose: the map reads as "how hard" not "who", so it
  // doesn't clash with the per-person accents. Endpoints suit light + dark cards.
  var t=c/max, lo=[255,206,110], hi=[222,60,45];
  return "rgb("+lerp(lo[0],hi[0],t)+","+lerp(lo[1],hi[1],t)+","+lerp(lo[2],hi[2],t)+")";
}
// Delts are three heads, not one: pressing is front delt, a raise is side delt and a face pull
// is rear delt. As one "Delts" bar the pressing hid how little side delt work the week had.
const MUSCLE_LABELS = {quads:"Quads",glutes:"Glutes",hamstrings:"Hamstrings",adductors:"Adductors",
  calves:"Calves",chest:"Chest",frontdelts:"Front delts",sidedelts:"Side delts",reardelts:"Rear delts",
  triceps:"Triceps",lats:"Lats",traps:"Traps",
  biceps:"Biceps",forearms:"Forearms",abs:"Abs",lowerback:"Lower back"};
// What the PROGRAMMED week trains, muscle by muscle - the gap check for anything
// that is getting missed.
// Counts PLANNED sets rather than logged ones on purpose: it answers "is anything
// missing from the plan", which is a design question and wants answering before
// adherence gets a say. Optional sessions don't count - they aren't the week.
// Mobility drills (logged in "Rounds") and flexibility tests (in cm) aren't
// training sets, so "What the week trains" leaves them out: they gave one person
// more adductor sets than the other purely because one drill list names an
// adductor exercise and the other doesn't.
function isMobilityWork(ex){ return isFlexTest(ex) || /^rounds?$/i.test(String((ex.cols||[])[0]||"").trim()); }
function weeklyCoverage(person){
  const m={}; Object.keys(MUSCLE_LABELS).forEach(k=>m[k]=0);
  const prog=progOf(person);
  orderedKeys(prog).forEach(k=>{
    const s=prog.sessions[k];
    if(!s || !daysOf(s).length) return;
    if(!ownsSession(k, person)) return;
    (s.exercises||[]).forEach(ex=>{
      if(isMobilityWork(ex)) return;
      const w=muscleWeights(ex.name||"", ex.muscles);
      const sets=Math.max(1, ex.sets||1);
      Object.keys(w).forEach(mk=>{ if(mk in m) m[mk]+=sets*w[mk]; });
    });
  });
  return m;
}
// Weighted sets this person has actually TICKED this week, per muscle. Same
// weighting as the planned side so the two bars are comparable - a half set
// planned and a half set done have to mean the same thing or the bar lies.
// Warm-up sets are excluded here exactly as they are everywhere else.
function weeklyDone(person){
  const m={}, wk=weekMonday(localDateStr());
  state.logs.forEach(function(l){
    if(!l || l.person!==person || weekMonday(l.date)!==wk) return;
    (l.entries||[]).forEach(function(en){
      const done=en.done||[], warm=en.warmup||[];
      if(!done.length || isMobilityWork(en)) return;
      const n=done.filter(function(i){ return warm.indexOf(i)<0; }).length;
      if(!n) return;
      const w=muscleWeights(en.name||"", en.muscles);
      Object.keys(w).forEach(function(k){ m[k]=(m[k]||0)+n*w[k]; });
    });
  });
  return m;
}
function coverageCardHtml(person){
  if(!orderedKeys(progOf(person)).length) return "";
  const m=weeklyCoverage(person), keys=Object.keys(MUSCLE_LABELS);
  const max=Math.max.apply(null, keys.map(k=>m[k]));
  if(!max) return "";
  const missing=keys.filter(k=>!m[k]);
  // What has actually been ticked this week, drawn inside the planned bar so the
  // two are read against each other rather than side by side.
  const dn=weeklyDone(person);
  const anyDone=Object.keys(dn).some(k=>dn[k]>0);
  const rows=keys.filter(k=>m[k]).sort((a,b)=>m[b]-m[a]).map(k=>{
    const planned=Math.round(m[k]/max*100);
    // Capped at the planned width: doing more than the plan is a good thing, not
    // a bar that overflows its track.
    const doneW=Math.min(planned, Math.round(Math.min(dn[k]||0, m[k])/max*100));
    // Design v3: planned is a grey track, ticked is the person's colour over it.
    // Siblings, not nested, so the fill is never dimmed by its track.
    return '<div class="cov-row"><span class="cov-name">'+esc(MUSCLE_LABELS[k])+'</span>'
    + '<span class="cov-bar v3">'
      + '<i style="width:'+planned+'%"></i>'
      + (doneW ? '<b style="width:'+doneW+'%"></b>' : '')
      + '</span>'
    + '<span class="cov-n">'+fmtSets(dn[k]||0)+'/'+fmtSets(m[k])+'</span></div>';
  }).join("");
  // The full counting rule (full set for the muscle doing the lift, half for a
  // helper; optional sessions and running left out) is in the Guide.
  return '<div class="card"><div class="sec-title">'+ico("dumbbell")+'What the week trains</div>'
    + '<div class="hint" style="margin:0 0 10px">Ticked / planned sets per muscle this week.</div>'+rows
    + (missing.length
        ? '<div class="ex-meta" style="margin-top:10px">Nothing trains: <b>'
          + missing.map(k=>esc(MUSCLE_LABELS[k])).join(", ")+'</b></div>'
        : '<div class="ex-meta" style="margin-top:10px">Every muscle group has work in it.</div>')
    + '</div>';
}
// Renders the exercise-dialog muscle-tag pills with `selected` pre-toggled.
function renderMuscleTags(container, selected){
  selected=(selected||[]).map(muscleKey);
  container.innerHTML = Object.keys(MUSCLE_LABELS).map(function(k){
    return '<button type="button" data-m="'+k+'" class="'+(selected.indexOf(k)>=0?"sel":"")+'">'+MUSCLE_LABELS[k]+'</button>';
  }).join("");
}
function readMuscleTags(container){
  return Array.prototype.slice.call(container.querySelectorAll("button.sel")).map(function(b){ return b.dataset.m; });
}
// What an exercise trains, split into the muscles that do it and the ones that
// help. Returns {p:[primary], s:[secondary]}.
//
// The split exists because counting every involved muscle equally flatters the
// compounds: bench, shoulder press and pushdowns would each count a full set of
// triceps, so a chest day reads as a triceps day. Counting only the prime mover -
// which is what this used to do - has the opposite fault, and it was the
// bigger one: triceps and biceps got credit for their isolation sets alone, while
// every press and every row they did went unrecorded.
//
// Secondaries are worth HALF a set (see muscleWeights). That is the usual
// fractional-set-counting convention rather than a measured constant - EMG shows a
// muscle is involved but does not convert cleanly into growth - so treat the map as
// a balance check, not a dose.
//
// Order matters: the specific rules return before the general ones can misfire.
function muscleRoles(name){
  var n=String(name).toLowerCase(), p=[], s=[];
  function P(){for(var i=0;i<arguments.length;i++){if(p.indexOf(arguments[i])<0)p.push(arguments[i]);}}
  function S(){for(var i=0;i<arguments.length;i++){if(s.indexOf(arguments[i])<0)s.push(arguments[i]);}}

  // Cardio first and it returns empty. This map counts SETS of resistance work;
  // a run is not sets. It also fixes a real misread: "Incline walk" was matching
  // the /incline/ in the bench-press rule, so a Zone 2 session counted as chest.
  // `cardio` tells muscleWeights to ignore any Works tags too, so a tagged treadmill
  // session still counts nothing.
  if(/\b(walk|run|jog|cycle|bike|treadmill)\b/.test(n)) return {p:[], s:[], cardio:true};

  // Before the squat rule, or "Leg press calf raise" picks up quads and glutes
  // from the /leg press/ in its own name - it was adding 3-4 phantom quad sets a
  // week. It is a calf raise; the leg press is just the machine it uses.
  if(/calf|calves/.test(n)) { P("calves"); return {p:p, s:s}; }
  // Likewise before the generic /row/ rule, which would call an erg a barbell row.
  if(/ski ?erg|row erg|rower|\berg\b|\bski\b/.test(n)) { P("lats","abs"); S("traps","triceps","biceps"); return {p:p, s:s}; }
  // A dead hang is a grip hold. The lats are stretched, not working.
  if(/dead ?hang/.test(n)) { P("forearms"); return {p:p, s:s}; }

  if(/deadlift/.test(n) && !/romanian|rdl|stiff/.test(n)) { P("hamstrings","glutes","lowerback"); S("traps","forearms","quads"); }
  else if(/romanian|rdl|stiff.?leg|good ?morning/.test(n)) { P("hamstrings","glutes"); S("lowerback","forearms"); }
  // No hamstrings from squats or lunges: they barely change length through a squat, and
  // squat training grows the quads and adductors but not the hamstrings (Kubo 2019). Lower
  // back only from a loaded bilateral squat; split squats, hack squats and the leg press
  // barely load the spine.
  else if(/squat|leg press|hack/.test(n)) { P("quads","glutes"); S("adductors");
    if(/squat/.test(n) && !/split|bulgarian|hack|goblet/.test(n)) S("lowerback"); }
  else if(/lunge|step.?up/.test(n)) { P("quads","glutes"); S("adductors"); }
  if(/leg extension/.test(n)) P("quads");
  if(/(lying|seated|leg)\s*curl/.test(n) || /hamstring/.test(n)) P("hamstrings");
  if(/abduction|glute|hip thrust/.test(n)) P("glutes");
  if(/adduction|adductor/.test(n)) P("adductors");

  // Hyrox stations. None of these were recognised originally, so a session built
  // around them read as a hole in the heatmap - see the weekly coverage card.
  if(/sled/.test(n)) { P("quads","glutes"); S("hamstrings","calves","traps","lats"); }
  if(/farmer|carry|suitcase/.test(n)) { P("forearms","traps"); S("abs","sidedelts"); }
  if(/wall ball/.test(n)) { P("quads","glutes","frontdelts"); S("abs"); }

  if(/pallof/.test(n)) P("abs");
  else if(/crunch|plank|sit.?up|leg raise|hanging|dead ?bug|russian twist|ab wheel|woodchop/.test(n)) P("abs");

  // A clean is a hip extension and a shrug; "& press" puts it overhead, not on the chest.
  if(/\bclean\b/.test(n)) { P("quads","glutes","hamstrings","traps");
    if(/press|jerk/.test(n)) { P("frontdelts"); S("triceps","sidedelts"); } }
  else if(/reverse fly/.test(n)) {}
  else if(/bench|chest press|incline (db |dumbbell )?press|crossover|fly|pec deck|push.?up/.test(n)
     || (/chest/.test(n) && !/row/.test(n))) { P("chest"); S("triceps","frontdelts"); }
  else if(/overhead press|shoulder press|ohp|military|arnold/.test(n)) { P("frontdelts"); S("triceps","sidedelts"); }
  else if(/press/.test(n) && !/leg|pallof/.test(n)) { P("chest"); S("triceps","frontdelts"); }

  if(/lateral raise|side raise|\blu raise/.test(n)) P("sidedelts");
  if(/rear delt|face pull|reverse fly/.test(n)) { P("reardelts"); S("traps"); }
  if(/\bdips?\b/.test(n)) { P("triceps","chest"); S("frontdelts"); }
  else if(/tricep|pushdown|skull|overhead ext/.test(n)) P("triceps");
  if(/pulldown|pull.?up|chin.?up/.test(n)) { P("lats"); S("biceps","traps"); }
  if(/row/.test(n)) { P("lats","traps"); S("biceps","reardelts"); }
  if(/hammer/.test(n)) P("biceps","forearms");
  else if(/curl/.test(n) && !/leg|lying|seated/.test(n)) { P("biceps"); S("forearms"); }
  if(/forearm|wrist/.test(n)) P("forearms");
  if(/back extension|hyperextension|lower back/.test(n)) { P("lowerback"); S("glutes","hamstrings"); }

  // Nothing is both: being the prime mover wins.
  s = s.filter(function(x){ return p.indexOf(x) < 0; });
  return {p:p, s:s};
}
// Everything involved, prime movers first. Used where a flat list is wanted - the
// exercise dialog's "Works" picker prefills from this.
function classifyMuscles(name){
  var r=muscleRoles(name);
  return r.p.concat(r.s);
}
// Muscle -> how much of a set it earns, from the exercise NAME plus any "Works"
// tags on it.
//
// When the rules recognise the name they decide everything, and the tags are not read.
// Letting a tag win was got wrong once: nearly every exercise already carries a tag
// written when the session was built, so the primary/secondary weighting never ran.
// Letting a tag ADD a muscle the rules left out was the next mistake (23 Nov
// 2026): "Dead hang" is tagged lats, so a grip hold scored two full lat sets. The tags
// now do only their stated job - rescuing an exercise whose name the rules can't read,
// each tagged muscle a full set. Cardio counts nothing, tagged or not.
function muscleWeights(name, tagged){
  var w={}, r=muscleRoles(name||"");
  if(r.cardio) return w;
  if(r.p.length || r.s.length){
    r.p.forEach(function(k){ w[k]=1; });
    r.s.forEach(function(k){ if(!(k in w)) w[k]=0.5; });
  } else (tagged||[]).forEach(function(k){ w[muscleKey(k)]=1; });
  return w;
}
// Tags saved before the delts were split say "delts". Read them as front delts, the
// head most unrecognised shoulder exercises (presses) train.
function muscleKey(k){ return k==="delts" ? "frontdelts" : k; }
// Set counts can now be fractional. Show them as "10.5" but "10", never "10.0".
function fmtSets(v){ return (Math.round(v*10)/10).toString(); }
// Muscle set-counts (warm-ups excluded) from a list of entries, and from logs.
function muscleSetsFromEntries(entries){
  var m={};
  (entries||[]).forEach(function(en){
    var w=muscleWeights(en.name||"", en.muscles);
    var sets=((en.rows&&en.rows.length)||0)-((en.warmup&&en.warmup.length)||0);
    Object.keys(w).forEach(function(mk){ m[mk]=(m[mk]||0)+sets*w[mk]; });
  });
  return m;
}
// Shade an SVG muscle map (by data-muscle) from a set-count map; returns the max.
// A path can name several muscles ("frontdelts sidedelts"): it shows their sum.
function paintMuscleMap(svgEl, museSets){
  var els=svgEl.querySelectorAll(".musc"), sum=function(el){
    return el.getAttribute("data-muscle").split(" ").reduce(function(a,mk){ return a+(museSets[mk]||0); }, 0); };
  var maxc=0; els.forEach(function(el){ maxc=Math.max(maxc, sum(el)); });
  els.forEach(function(el){
    var cval=sum(el);
    el.style.fill = muscleColor(cval,maxc);
    var ti=el.querySelector("title");
    if(ti){ var base=ti.textContent.replace(/:.*$/,""); ti.textContent=base+": "+cval+" set"+(cval===1?"":"s"); }
  });
  return maxc;
}
// One-tap "that swap was a keeper" - copies a today-only exercise into the
// program for next time. Strips the todayOnly marker so it becomes a normal
// programmed exercise.
function promoteTodayExercise(prog, sessionKey, ex, btn){
  const sess=prog.sessions[sessionKey];
  if(!sess){ toast("That session no longer exists"); return; }
  const def=clone(ex); delete def.todayOnly;
  sess.exercises.push(def);
  saveProgram(prog);
  btn.disabled=true; btn.textContent="Added ✓";
  toast("Added "+def.name+" to "+sess.name);
}
function showSaveSummary(volume, prs, entries, promotable, promoteKey){
  var prHtml = prs.length
    ? prs.map(function(pr){return '<div style="background:#fff7e0;border:1px solid #f0dca0;border-radius:8px;padding:6px 10px;margin:6px 0;font-size:13.5px;font-weight:700;color:#8a6d1a">🥇 New PR &middot; '+esc(pr.name)+' &middot; '+(pr.hold!=null ? fmtHold(pr.hold)+(pr.weight?' at '+pr.weight+' kg':'') : pr.weight+' kg')+'</div>';}).join("")
    : '';
  if(volume>0){
    var c=volCompare(volume);
    document.getElementById("saveEmoji").textContent=c.emoji;
    document.getElementById("saveVol").textContent=volume.toLocaleString()+" kg moved";
    document.getElementById("saveCompare").textContent="That's "+c.text+"!";
  } else {
    document.getElementById("saveEmoji").textContent="🏃";
    document.getElementById("saveVol").textContent="Session saved";
    document.getElementById("saveCompare").textContent="Great conditioning work!";
  }
  var muscleSets=muscleSetsFromEntries(entries);
  var wrap=document.getElementById("muscleWrap");
  if(paintMuscleMap(document.getElementById("muscleSvg"), muscleSets)>0) wrap.style.display="";
  else wrap.style.display="none";
  document.getElementById("savePRs").innerHTML=prHtml;
  const promoteEl=document.getElementById("savePromote");
  const extras=promotable||[];
  const prog=progOf(), sess=prog.sessions[promoteKey];
  if(promoteEl){
    promoteEl.innerHTML = (extras.length && sess)
      ? '<div class="hint" style="margin:10px 0 6px">Added just for today. Keep '
        + (extras.length===1?'it':'them')+' in <b>'+esc(sess.name)+'</b> from now on?</div>'
        + extras.map(function(ex,i){
            return '<div class="row" style="justify-content:space-between;align-items:center;gap:8px;margin-bottom:5px">'
              + '<span style="font-size:13px">'+esc(ex.name)+'</span>'
              + '<button class="mini" data-promote="'+i+'">&#10133; Add to program</button></div>';
          }).join("")
      : '';
    promoteEl.querySelectorAll("[data-promote]").forEach(function(b){
      b.onclick=function(){ promoteTodayExercise(prog, promoteKey, extras[+b.dataset.promote], b); };
    });
  }
  document.getElementById("saveDlg").showModal();
}
document.getElementById("saveDlgOk").onclick=function(){ document.getElementById("saveDlg").close(); };

// Home dashboard - the hub landing: greeting + today's session, coach card,
// this-week stat tiles, last session, last Zone 2 run, last intervals,
// bodyweight trend, goals.
// Reuses existing helpers; links out to the detailed tabs.
// The five Garmin HR training zones. Reference info (what each zone's bpm band is),
// not time spent in them - written by mcp-garmin's `--hrzones` into state.hrZones,
// keyed by person name. Renders nothing at all until that's been run for someone.
const HR_ZONE_NAMES=["Warm up","Easy","Aerobic","Threshold","Maximum"];
// 💤 Sleep & recovery, from whatever nights the watch was actually worn (mcp-garmin
// `--wellness` writes state.wellness). Renders NOTHING at all when there's no data -
// no empty card, no "not set up" copy - so an install with no Garmin, or a watch that
// only goes on for the gym, looks exactly as it did before this existed.
//
// Every row is independently optional for the same reason: HRV needs about three
// weeks of overnight wear before Garmin will give it a status, and training readiness
// needs more still, so a first night arrives with sleep and nothing else.
// Hours and minutes with the unit written out ("1h 17m", "6m") - unambiguous for a
// sleep stage in a way a colon-separated clock isn't at a glance.
function fmtHm(sec){
  sec=Math.round(sec||0);
  const h=Math.floor(sec/3600), m=Math.round((sec%3600)/60);
  return h? h+"h "+(m<10?"0":"")+m+"m" : m+"m";
}
function recoveryCardHtml(person){
  if(!featOn(person, "garmin")) return "";
  const all=(state.wellness&&state.wellness[person])||{};
  const dates=Object.keys(all).filter(d=>all[d]&&Object.keys(all[d]).length).sort();
  if(!dates.length) return "";
  const last=dates[dates.length-1], w=all[last];
  // Design v3: duration big, score beside it, the stages as one stacked bar,
  // then HRV / resting HR / breathing as a row of stats; the rest on a small line.
  const big=[];
  if(w.sleep) big.push('<span class="sleep-dur num">'+esc(w.sleep)+'</span>');
  if(w.sleep_score!=null) big.push('<span class="pill num">score '+w.sleep_score+'</span>');
  const stat=(v,lab)=>'<div class="mstat"><b class="num">'+v+'</b><span>'+lab+'</span></div>';
  const stats=[];
  if(w.hrv_ms!=null) stats.push(stat(w.hrv_ms+'<small> ms</small>', 'HRV'+(w.hrv_status?' · '+esc(w.hrv_status):'')));
  if(w.resting_hr!=null) stats.push(stat(w.resting_hr, 'resting HR'));
  if(w.respiration!=null) stats.push(stat(w.respiration, 'breaths/min'));
  const bits=[];
  if(w.readiness!=null) bits.push("readiness "+w.readiness+"/100");
  if(w.overnight_hr!=null) bits.push("overnight HR "+w.overnight_hr);
  if(w.sleep_stress!=null) bits.push("stress "+w.sleep_stress);
  const stg=[["deep",w.deep_sec,"Deep"],["rem",w.rem_sec,"REM"],["light",w.light_sec,"Light"],["awake",w.awake_sec,"Awake"]].filter(x=>x[1]>0);
  const stTot=stg.reduce((t,x)=>t+x[1],0);
  const stageBar = stTot ? '<div class="stagebar">'+stg.map(x=>'<i class="stg-'+x[0]+'" style="width:'+(x[1]/stTot*100).toFixed(1)+'%"></i>').join("")+'</div>'
    + '<div class="stagekey">'+stg.map(x=>'<span><i class="stg-'+x[0]+'"></i>'+x[2]+' <b class="num">'+fmtHm(x[1])+'</b></span>').join("")+'</div>' : '';
  // Sleep stages as one line rather than a second chart - it's context for the
  // duration above, not something anyone trends off a phone card. Deliberately not
  // fmtDuration: that gives h:mm:ss, so 6 minutes awake printed as "6:00" next to
  // "1:17:00" of deep sleep reads as six hours awake.
  const st=[];
  if(w.deep_sec!=null) st.push("deep "+fmtHm(w.deep_sec));
  if(w.rem_sec!=null) st.push("REM "+fmtHm(w.rem_sec));
  if(w.light_sec!=null) st.push("light "+fmtHm(w.light_sec));
  if(w.awake_sec) st.push("awake "+fmtHm(w.awake_sec));
  if(!big.length && !stats.length && !bits.length) return "";
  return '<div class="card"><div class="sec-title">'+ico("moon")+'Sleep &amp; recovery</div>'
    + (big.length?'<div class="row" style="gap:10px;align-items:center;margin-bottom:8px">'+big.join("")+'</div>':'')
    + (stageBar || (st.length?'<div class="ex-meta">'+esc(st.join(' · '))+'</div>':''))
    + (stats.length?'<div class="mstats">'+stats.join("")+'</div>':'')
    + (bits.length?'<div class="ex-meta num" style="margin-top:8px">'+bits.join(' · ')+'</div>':'')
    + '<div class="hint" style="margin-top:6px">From Garmin · '+esc(relTime(last))
    + (dates.length>1?' · '+dates.length+' nights on record':'')+'</div></div>';
}
function hrZonesCardHtml(person){
  if(!featOn(person, "garmin")) return "";
  const z=(state.hrZones&&state.hrZones[person])||null;
  if(!z || !Array.isArray(z.floors) || z.floors.length<5) return "";
  const stat=(lab,v)=> v==null?"":lab+' <b>'+esc(String(v))+'</b>';
  const stats=[stat("Max",z.maxHr), stat("Resting",z.restingHr), stat("Threshold",z.thresholdHr)].filter(Boolean);
  const rows=z.floors.map(function(lo,i){
    // Each zone runs up to just under the next zone's floor; the top one runs to max HR.
    const nextLo=z.floors[i+1];
    const hi = nextLo!=null ? nextLo-1 : ((z.maxHr!=null && z.maxHr>lo) ? z.maxHr : null);
    return '<div class="hrz-row"><span class="hrz-dot" data-z="'+(i+1)+'"></span>'
      + '<span class="hrz-name">Z'+(i+1)+' <span class="hrz-sub">'+esc(HR_ZONE_NAMES[i])+'</span></span>'
      + '<span class="hrz-range">'+esc(hi!=null ? lo+"-"+hi : lo+"+")+' bpm</span></div>';
  }).join("");
  return '<div class="card"><div class="sec-title">'+ico("heart")+'Heart rate zones</div>'
    + (stats.length?'<div class="ex-meta num" style="margin-bottom:8px">'+stats.join(' · ')+' bpm</div>':'')
    + rows
    + '<div class="hint" style="margin-top:6px">From Garmin'
    + (z.updated?' · updated '+esc(relTime(String(z.updated).slice(0,10))):'')+'</div></div>';
}
// Stacked bar of where a run's time actually sat across the HR zones (seconds per
// zone, Z1..Z5, from Garmin - see mcp-garmin fetch_hr_zone_times). Complements the
// zone-range card above: that says what the bands are, this says which you were in.
function hrZoneBarHtml(secs, person){
  if(!Array.isArray(secs) || !featOn(person, "garmin")) return "";
  const total=secs.reduce(function(t,s){ return t+(s||0); },0);
  if(total<=0) return "";
  const bar=secs.map(function(s,i){
    return (s>0) ? '<span class="hrzbar-seg" data-z="'+(i+1)+'" style="width:'+(s/total*100).toFixed(2)+'%"'
      + ' title="Z'+(i+1)+' '+esc(HR_ZONE_NAMES[i])+' · '+esc(fmtDuration(s))+'"></span>' : '';
  }).join("");
  let top=0;
  secs.forEach(function(s,i){ if((s||0)>(secs[top]||0)) top=i; });
  return '<div class="hrzbar">'+bar+'</div>'
    + '<div class="ex-meta" style="margin-top:5px">Mostly <b>Z'+(top+1)+' '+esc(HR_ZONE_NAMES[top])+'</b> · '
    + esc(fmtDuration(secs[top]))+' of '+esc(fmtDuration(total))
    + ' ('+Math.round(secs[top]/total*100)+'%)</div>';
}
// Estimated 5k. Normally the coach's considered figure (written via write_coaching's
// five_k), which weighs Garmin's race prediction against the runs actually logged.
// Until the coach has looked, Garmin's own prediction shows instead - clearly marked
// unreviewed, because that model runs optimistic without hard efforts to learn from.
function fiveKCardHtml(person){
  if(!featOn(person, "garmin")) return "";
  const est=coachOf(person).fiveK;
  const pred=(state.racePredictions&&state.racePredictions[person])||null;
  let time, pace, basis, conf, when;
  if(est && est.time){
    time=est.time;
    pace=est.pace||"";
    basis=est.basis||"";
    conf=(est.confidence||"").toLowerCase();
    when=est.updated ? "Coach · "+relTime(String(est.updated).slice(0,10)) : "From your coach";
  } else if(pred && pred["5k"]){
    time=fmtDuration(pred["5k"]);
    pace=fmtDuration(pred["5k"]/5);
    basis="Garmin's own prediction - your coach hasn't reviewed this against your logged runs yet.";
    conf="unreviewed";
    when=pred.updated ? "Garmin · "+relTime(String(pred.updated).slice(0,10)) : "From Garmin";
  } else return "";
  return '<div class="card"><div class="flex-between" style="align-items:baseline">'
    + '<div class="sec-title" style="margin:0">'+ico("flag")+'Estimated 5k</div>'
    + (conf?'<span class="conf" data-c="'+esc(conf)+'">'+esc(conf)+(conf==="unreviewed"?"":" confidence")+'</span>':'')
    + '</div>'
    + '<div class="fivek">'+esc(time)+(pace?'<span class="sub"> · '+esc(pace)+' /km</span>':'')+'</div>'
    + (basis?'<div class="ex-meta" style="margin-top:2px">'+esc(basis)+'</div>':'')
    + '<div class="hint" style="margin-top:5px">'+esc(when)+'</div></div>';
}
// The coach's next-cardio assignment. Unlike the other coach notes this one
// isn't only advice - while it's live it decides which cardio session the app
// opens on a day two of them share (see sessionForDate). Once a cardio session
// has been logged it stays on screen but goes quiet, so you can still see what
// was asked for without a fortnight-old prescription still driving the app.
function nextCardioCardHtml(person){
  const nc=coachOf(person).nextCardio;
  if(!nc || !nc.session || !nextCardioLives(nc)) return "";
  const live=!!liveNextCardio();
  const when=nc.updated ? "Coach · "+relTime(String(nc.updated).slice(0,10)) : "From your coach";
  return '<div class="card coach-card'+(live?'':' spent')+'">'
    + '<div class="flex-between" style="align-items:baseline">'
      + '<div class="sec-title" style="margin:0">'+ico("bolt")+'Next cardio</div>'
      + '<span class="conf" data-c="'+(live?'assigned':'done')+'">'+(live?'assigned':'done')+'</span>'
    + '</div>'
    + '<h3 class="home-h">'+esc(nc.session)+'</h3>'
    + (nc.focus?'<div style="white-space:pre-wrap">'+esc(nc.focus)+'</div>':'')
    + (nc.why?'<div class="ex-meta" style="margin-top:4px">'+esc(nc.why)+'</div>':'')
    + '<div class="hint" style="margin-top:5px">'+esc(when)
      + (live?' · this is the one the app will open for you'
             :' · done - the app is back to alternating until your coach looks again')+'</div>'
    + '</div>';
}
function sessionSwapCardHtml(person){
  const sw=coachOf(person).sessionSwap;
  if(!sw || !sw.session || !sessionKeyByName(sw.session)) return "";
  const live=!!liveSessionSwap();
  const when=sw.updated ? "Coach · "+relTime(String(sw.updated).slice(0,10)) : "From your coach";
  return '<div class="card coach-card'+(live?'':' spent')+'">'
    + '<div class="flex-between" style="align-items:baseline">'
      + '<div class="sec-title" style="margin:0">'+ico("calendar")+'This '+esc(sw.day)+'</div>'
      + '<span class="conf" data-c="'+(live?'assigned':'done')+'">'+(live?'assigned':'done')+'</span>'
    + '</div>'
    + '<h3 class="home-h">'+esc(sw.session)+'</h3>'
    + (sw.why?'<div style="white-space:pre-wrap">'+esc(sw.why)+'</div>':'')
    + '<div class="hint" style="margin-top:5px">'+esc(when)
      + (live?' · this is the one the app will open on '+esc(sw.day)
             :' · done - '+esc(sw.day)+' is back to its usual session')+'</div>'
    + '</div>';
}
// The coach's weekly note, kept short in whole sentences: as many as fit in
// WEEK_NOTE_CHARS, and always the first one, so nothing stops mid-sentence.
const WEEK_NOTE_CHARS=220;
function shortNote(text){
  const sentences=String(text||"").replace(/\s+/g," ").trim().replace(/([.!?])\s+/g,"$1\u0000").split("\u0000");
  let out=sentences[0]||"";
  for(let i=1;i<sentences.length && (out+" "+sentences[i]).length<=WEEK_NOTE_CHARS;i++) out+=" "+sentences[i];
  return out;
}
// Week review: from the Friday 20:30 coaching run until Monday night, one line of the
// week's numbers and the start of the coach's weekly note (shortNote) - only when that
// note was written on or after the week's Friday. On Monday the week is the one just
// finished. `now` is injectable for tests.
function weekReviewCardHtml(person, now){
  const d=now ? new Date(now) : new Date(), dow=d.getDay();
  if(!(dow===6 || dow===0 || dow===1 || (dow===5 && d.getHours()>=20))) return "";
  const today=localDateStr(d), wk=weekMonday(dow===1 ? shiftDate(today,-3) : today);
  const logs=state.logs.filter(l=>l.person===person && weekMonday(l.date)===wk);
  const prog=progOf(person);
  const planned=new Set([].concat(...prog.order.filter(k=>ownsSession(k, person)).map(k=>daysOf(prog.sessions[k])))).size;
  const days=new Set(logs.map(l=>l.date)).size;
  const vol=logs.reduce((t,l)=>t+logVolume(l),0);
  const prevVol=(weeklyVolumes(person).find(w=>w.week===shiftDate(wk,-7))||{}).volume||0;
  const change=prevVol ? Math.round((vol-prevVol)/prevVol*100) : null;
  const prs=logs.reduce((t,l)=>t+(l.entries||[]).filter(e=>e.pr).length,0);
  const coach=coachOf(person);
  const fresh=coach.overall && coach.updated && localDateStr(new Date(coach.updated))>=shiftDate(wk,4);
  const bits=[days+' of '+planned+' days', vol.toLocaleString()+' kg'+(change!=null?' ('+(change>0?'+':'')+change+'%)':''), prs+' PR'+(prs===1?'':'s')];
  return '<div class="card"><div class="sec-title">'+ico("flag")+'Week review</div>'
    + '<div class="ex-meta num">'+bits.join(' · ')+'</div>'
    + (fresh ? '<div style="margin-top:8px">'+esc(shortNote(coach.overall))+'</div>' : '')
    + '</div>';
}
// Questions from the coach (state.coachQuestions[person]). An open one shows its reason and a
// box for the answer. Saving marks it answered and folds it to a one-line row that can be
// reopened; closed ones (the coach is done with them) are not shown. An unsaved answer is kept
// per person+question (and in localStorage), so a person switch or a sync re-render never loses
// it or shows it to the other person.
const CQ_DRAFT_KEY="flLiveTracker_cqdraft_v1";
const CQ_RANK={safety:0, blocking:1, routine:2, optional:3};
let coachQDrafts=(function(){ try{ return JSON.parse(localStorage.getItem(CQ_DRAFT_KEY))||{}; }catch(e){ return {}; } })();
let coachQEditing={};
function cqKey(person, id){ return person+"|"+id; }
function cqDraftSet(key, text){
  if(text) coachQDrafts[key]=text; else delete coachQDrafts[key];
  try{ localStorage.setItem(CQ_DRAFT_KEY, JSON.stringify(coachQDrafts)); }catch(e){}
}
function personQuestions(person){
  if(!featOn(person, "garmin")) return [];
  const list=(state.coachQuestions||{})[person];
  return (Array.isArray(list)?list:[]).filter(q=>q && q.id && q.status!=="closed");
}
function coachQuestionsCardHtml(person){
  const all=personQuestions(person);
  if(!all.length) return "";
  const rank=q=>CQ_RANK[q.priority]!=null ? CQ_RANK[q.priority] : CQ_RANK.routine;
  const editing=q=>!!coachQEditing[cqKey(person,q.id)];
  const open=all.filter(q=>q.status!=="answered" || editing(q)).sort((a,b)=>rank(a)-rank(b));
  const done=all.filter(q=>q.status==="answered" && !editing(q));
  const form=q=>{
    const key=cqKey(person,q.id), text=key in coachQDrafts ? coachQDrafts[key] : (q.answer||"");
    return '<div class="cq"><div class="cq-q">'+esc(q.question)
      + (q.priority==="safety"?' <span class="conf" data-c="low">safety</span>':'')+'</div>'
      + (q.why?'<div class="ex-meta">'+esc(q.why)+'</div>':'')
      + '<textarea data-cqa rows="3" placeholder="Your answer">'+esc(text)+'</textarea>'
      + '<div class="cq-actions">'+(q.status==="answered"?'<button class="mini" data-cqcancel="'+esc(q.id)+'">Cancel</button>':'')
      + '<button class="mini" data-cqsave="'+esc(q.id)+'">Save</button></div></div>';
  };
  const row=q=>'<div class="cq cq-row"><span class="conf">Answered</span><span class="cq-line">'+esc(q.question)
    + '</span><button class="mini" data-cqedit="'+esc(q.id)+'">Edit</button></div>';
  return '<div class="card coach-card"><div class="flex-between" style="align-items:baseline">'
    + '<div class="sec-title" style="margin:0">'+ico("chat")+'Questions from your coach</div>'
    + (open.length?'<span class="conf" data-c="assigned">'+open.length+' open</span>':'')+'</div>'
    + open.map(form).join("")+done.map(row).join("")+'</div>';
}
function wireCoachQuestions(person){
  const find=id=>personQuestions(person).find(q=>String(q.id)===id);
  document.querySelectorAll("[data-cqa]").forEach(ta=>{
    const id=ta.closest(".cq").querySelector("[data-cqsave]").dataset.cqsave;
    ta.addEventListener("input",()=>cqDraftSet(cqKey(person,id), ta.value));
  });
  document.querySelectorAll("[data-cqsave]").forEach(b=>b.onclick=()=>{
    const q=find(b.dataset.cqsave), v=b.closest(".cq").querySelector("textarea").value.trim();
    if(!q) return;
    if(!v){ toast("Type an answer first"); return; }
    Object.assign(q,{answer:v, answeredAt:localDateStr(), status:"answered", updatedAt:Date.now()});
    cqDraftSet(cqKey(person,q.id), ""); delete coachQEditing[cqKey(person,q.id)];
    save(); syncNow(true); renderView(); toast("Answer saved");
  });
  document.querySelectorAll("[data-cqedit]").forEach(b=>b.onclick=()=>{ coachQEditing[cqKey(person,b.dataset.cqedit)]=true; renderView(); });
  document.querySelectorAll("[data-cqcancel]").forEach(b=>b.onclick=()=>{
    const key=cqKey(person,b.dataset.cqcancel);
    cqDraftSet(key, ""); delete coachQEditing[key]; renderView();
  });
}
// The two cardio sessions are different jobs and read completely differently,
// so they get a card each. One combined "last run" only ever showed whichever
// came last - and worse, it could never show the intervals at all, because it
// keyed on isRunning() (distance + time) and treadmill reps are logged as
// speeds. Interval sessions, HR data and all, were invisible here.
function cardioCardHtml(log, title, lead, pc){
  const g=log.garmin||{}, structure=intervalStructureText(g);
  const bits=[];
  if(lead) bits.push(lead);
  // Garmin's moving time, not the session timer: this card is about the run,
  // and everything beside it (HR, the zone bar) already is. The timer covers
  // the whole gym session, so on a cardio+core day it read 1:12:33 next to an
  // 18:31 zone bar. Falls back to the timer when there's no watch data.
  if(g.moving_time) bits.push(g.moving_time);
  else if(log.durationSec) bits.push(fmtDuration(log.durationSec));
  // Red heart for the average, orange for the peak - the same direction the
  // zone palette runs (--hrz2 green through --hrz4 orange to --hrz5 red), so
  // the hotter number reads as the hotter colour rather than needing the label.
  if(g.avg_hr!=null) bits.push(g.avg_hr+' avg HR');
  if(g.max_hr!=null) bits.push(g.max_hr+' max');
  return '<div class="card"><div class="flex-between"><div class="sec-title" style="margin:0">'+title+'</div>'
    + '<button class="mini" data-home-go="history">History →</button></div>'
    + '<h3 class="home-h">'+esc(log.sessionName)+' <span class="pill" data-sw="'+pc+'">'+relTime(log.date)+'</span></h3>'
    + '<div class="ex-meta num">'+(bits.length?bits.map(esc).join(' · '):'-')+garminStatus(log)+'</div>'
    + (structure?'<div class="ex-meta" style="margin-top:3px">'+esc(structure)+'</div>':'')
    + hrZoneBarHtml(g.hr_zone_secs, log.person)+'</div>';
}
function todayCardHtml(sess, pLogs){
  // This card follows curSession (so Log it → takes you where you were), but it
  // used to call that "today's session" unconditionally - pick anything else on
  // the Log tab and Home would insist that was today. Only claim it's today's
  // when the calendar agrees. Matters most for an Optional session, which the
  // calendar deliberately never picks, and on Sat/Sun, where nothing is
  // scheduled and curSession is just a fallback.
  const todayKey=sessionForDate(localDateStr());
  const isToday=!!todayKey && curSession===todayKey;
  // Anything else already saved today (the run on a run + core day): a ticked
  // line, so the card doesn't look like the whole day is still to do.
  const doneToday=pLogs.filter(l=>l.date===localDateStr() && l.sessionKey!==curSession);
  return '<div class="card today-card">'
    + '<div class="sec-title">'+(isToday?'Today’s session':'Selected session')+'</div>'
    + '<div class="today-name">'+esc(sess?sess.name:"-")+'</div>'
    + (sess?'<div class="today-day">'+esc(dayText(sess))+'</div>':'')
    + doneToday.map(l=>'<div class="today-done">'+ico("check")+esc(l.sessionName)+' logged today</div>').join("")
    + '<button class="btn btn-primary" id="homeLogBtn">Log it →</button>'
    + '</div>';
}
function homeTilesHtml(p, pLogs){
  const thisWk=weekMonday(localDateStr());
  const wkLogs=pLogs.filter(l=>weekMonday(l.date)===thisWk);
  const wkVol=wkLogs.reduce((t,l)=>t+logVolume(l),0);
  const bwOn=featOn(p, "body"), bw=bwFor(p);
  const latest=bw.length? bw[bw.length-1] : null;
  let bwDelta="";
  if(bw.length>=2){ const d=Math.round((bw[bw.length-1].kg-bw[bw.length-2].kg)*10)/10; bwDelta = d>0?'▲ '+d:d<0?'▼ '+Math.abs(d):'-'; }
  return '<div class="tiles home-tiles'+(bwOn?'':' odd')+'">'
    + '<div class="tile"><div class="big">'+wkLogs.length+'</div><div class="lbl">sessions this week</div></div>'
    + '<div class="tile"><div class="big">'+wkVol.toLocaleString()+'</div><div class="lbl">kg volume this week</div></div>'
    + (bwOn ? '<div class="tile"><div class="big">'+(latest? latest.kg+'<span class="sub"> kg</span>':'-')+'</div><div class="lbl">bodyweight'+(bwDelta?' · '+bwDelta:'')+'</div></div>' : '')
    + '<div class="tile"><div class="big">'+pLogs.length+'</div><div class="lbl">sessions logged</div></div>'
    + '</div>';
}
function lastSessionCardHtml(last, pc){
  if(!last) return '<div class="card empty">No sessions logged yet.<br>Tap <b>Log it</b> on <b>Home</b> to record your first one.</div>';
  const pr=(last.entries||[]).some(e=>e.pr), lastVol=logVolume(last);
  return '<div class="card"><div class="flex-between"><div class="sec-title" style="margin:0">Last session</div>'
    + '<button class="mini" data-home-go="history">History →</button></div>'
    + '<h3 class="home-h">'+esc(last.sessionName)+(pr?' '+PR_BADGE:'')+' <span class="pill" data-sw="'+pc+'">'+relTime(last.date)+'</span></h3>'
    + '<div class="ex-meta num">'+esc(last.date)+(last.difficulty?' · difficulty '+last.difficulty+'/10':"")+(lastVol?' · '+lastVol.toLocaleString()+' kg':"")+(last.durationSec?' · '+fmtDuration(last.durationSec):"")+garminStatus(last)+'</div>'
    + '</div>';
}
function renderHome(){
  const p=state.people[state.activePerson];
  const pc = personSwatch(p);
  const pLogs=state.logs.filter(l=>l.person===p).sort((a,b)=> (a.date<b.date?1:a.date>b.date?-1:b.id-a.id));
  const last=pLogs[0];
  const lastRun=pLogs.find(l=>(l.entries||[]).some(e=>isRunning(e)));
  const lastIntervals=pLogs.find(l=>(l.entries||[]).some(e=>isIntervalEntry(e, p)));
  const coach=coachOf(p);
  const sess=progOf().sessions[curSession];
  let html=programEditBannerHtml()+todayCardHtml(sess, pLogs);

  html += sessionSwapCardHtml(p);

  // Only the coach's note for the session above. The general
  // note and the next-cardio card left Home; the Session tab still shows the latter.
  const coachSessNote=(coach.bySession && sess && coach.bySession[sess.name])||"";
  if(coachSessNote){
    html+=noteCard("chat", 'Coach · '+esc(sess.name)+(coach.updated?' &middot; '+relTime(coach.updated):""), esc(coachSessNote), "coach-card");
  }
  html += coachQuestionsCardHtml(p);
  html += weekReviewCardHtml(p);
  html += homeTilesHtml(p, pLogs);

  if(hasFoodData(p)){
    const ft=foodTarget(p), fd=foodDays(p)[localDateStr()]||{kcal:0, protein:0};
    html+='<div class="card"><div class="flex-between"><div class="sec-title" style="margin:0">'+ico("target")+'Food today</div>'
      + '<button class="mini" data-home-go="food">Food →</button></div>'
      + '<div style="margin-top:8px">'+foodBarHtml("Calories", fd.kcal, ft.kcal, "")+foodBarHtml("Protein", fd.protein, ft.protein, " g")+'</div></div>';
  }
  if(featOn(p, "body") && measurementsDue(p)){
    html+='<div class="card flex-between"><div class="sec-title" style="margin:0">'+ico("trend")+'Measurements due</div>'
      + '<button class="mini" data-home-go="body">Body →</button></div>';
  }

  html += lastSessionCardHtml(last, pc);

  if(lastRun){
    const runEntry=(lastRun.entries||[]).find(e=>isRunning(e));
    const km=(runEntry.rows||[]).reduce((t,r)=>t+(parseFloat(r[0])||0),0);
    const best=bestPaceFromEntry(runEntry);
    const lead=[km?(Math.round(km*100)/100)+' km':'', best?'best '+best:''].filter(Boolean).join(' · ');
    html+=cardioCardHtml(lastRun, ico("run")+'Last Zone 2 run', lead, pc);
  }
  if(lastIntervals){
    const ivEntry=(lastIntervals.entries||[]).find(e=>isIntervalEntry(e, p));
    const best=bestSpeedFromEntry(ivEntry);
    html+=cardioCardHtml(lastIntervals, ico("bolt")+'Last intervals', best?'best '+best:'', pc);
  }

  // Recovery, the 5k estimate, zones, then the week at the bottom.
  // The bodyweight trend and goals live in Progress > Body.
  html += recoveryCardHtml(p);
  html += fiveKCardHtml(p);
  html += hrZonesCardHtml(p);
  html += coverageCardHtml(p);

  // The coach's history lives in its own file that only the coach reads and
  // writes (see coachingLogPath in mcp-coach/server.py), so Home has no card for
  // it. The CURRENT notes (state.coaching) are the Coach cards.

  document.getElementById("view").innerHTML=html;

  const go=tab=>switchTab(tab);
  const lb=document.getElementById("homeLogBtn"); if(lb) lb.onclick=()=>go("log");
  document.querySelectorAll("[data-home-go]").forEach(b=>b.onclick=()=>go(b.dataset.homeGo));
  wireCoachQuestions(p);
  wireProgramEditButtons();
}

function renderView(){
  if(!state.people[0] && !state.people[1]){ renderCreateAccount(0); return; }
  // No sessions yet: nothing to log, chart or review, so Program is the only
  // useful place. syncTabButtons keeps the bar honest about the redirect -
  // otherwise tapping Session on a blank install lit Session and showed Program.
  if(!progOf().order.length){ activeTab="edit"; syncTabButtons(); }
  if(!progOf().sessions[curSession]) curSession=sessionForDate(curDate)||progOf().order[0];
  if(progOf().order.length) followActivePerson();
  // Leaving the Session tab ends the visit, so coming back asks again about any
  // change still waiting (see maybeShowChangeDialog).
  if(activeTab!=="log") pcVisit=null;
  updateHeader();
  if(activeTab==="home") renderHome();
  else if(activeTab==="log") renderLog();
  else if(activeTab==="history") renderHistory();
  else if(activeTab==="progress") renderProgress();
  // "body" is no longer a tab of its own - it's the Body pane of Progress. Kept
  // as a route so an old persisted tab value, or Home's ⚖ arrow, still lands
  // somewhere sensible instead of a blank view.
  else if(activeTab==="body"){ activeTab="progress"; progressPane="body"; renderProgress(); syncTabButtons(); }
  else if(activeTab==="food"){ activeTab="progress"; progressPane="food"; renderProgress(); syncTabButtons(); }
  else if(activeTab==="edit") renderEdit();
  else if(activeTab==="help") renderHelp();
  // Last, because the person toggle and every tab button come through here: the
  // rest bar belongs to whoever is selected now, not whoever was a moment ago.
  updateRestUI();
  updateSetsBar();
  keepAwake();
}
// Work sets ticked against work sets on the form, for whoever is selected.
// Warm-up rows count in neither. A card whose work sets are all ticked gets a
// border in the person's colour (19 Oct).
function updateSetsBar(){
  const bar=document.getElementById("setsBar"); if(!bar) return;
  const work=tr=>!tr.classList.contains("wset");
  const rows=activeTab==="log" ? Array.from(document.querySelectorAll("#exForm tbody tr")).filter(work) : [];
  bar.hidden=!rows.length;
  if(!rows.length) return;
  const done=rows.filter(tr=>tr.classList.contains("done")).length;
  document.getElementById("setsText").textContent=done+" / "+rows.length+" sets";
  document.getElementById("setsFill").style.width=(100*done/rows.length)+"%";
  document.querySelectorAll("#exForm .ex").forEach(card=>{
    const own=Array.from(card.querySelectorAll("tbody tr")).filter(work);
    card.classList.toggle("ex-done", own.length>0 && own.every(tr=>tr.classList.contains("done")));
  });
  updateTimeBar();
}
// Time so far against how long this session usually takes this person: the
// average of their last three timed logs of it (2 Nov). Hidden until
// there is a past one to compare with.
const TIME_BAR_LOGS=3;
function updateTimeBar(){
  const row=document.getElementById("timeRow"); if(!row) return;
  const past=activeTab==="log" ? timedLogsFor(state.people[state.activePerson], curSession).slice(-TIME_BAR_LOGS) : [];
  row.hidden=!past.length;
  document.getElementById("setsBar").classList.toggle("two", !!past.length);
  if(!past.length) return;
  const usual=past.reduce((a,l)=>a+l.durationSec,0)/past.length, spent=timerElapsed(getTimer());
  document.getElementById("timeText").textContent=fmtDuration(spent)+" / ~"+Math.round(usual/60)+" min";
  const fill=document.getElementById("timeFill");
  fill.style.width=Math.min(100, 100*spent/usual)+"%";
  fill.classList.toggle("over", spent>usual);
}
// The screen stays on while the Session tab is showing (2 Nov), where
// the phone allows it. An iPhone home-screen app needs iOS 18.4 or later. The
// phone drops the lock whenever the app is hidden, so it is asked for again on
// the way back.
let wakeLock=null, wakeAsk=null;
function keepAwake(){
  const want=()=>activeTab==="log" && document.visibilityState==="visible";
  if(!want()){ if(wakeLock){ wakeLock.release().catch(()=>{}); wakeLock=null; } return; }
  if(wakeLock || wakeAsk || !("wakeLock" in navigator)) return;
  wakeAsk=navigator.wakeLock.request("screen").then(l=>{
    wakeLock=l;
    l.addEventListener("release", ()=>{ if(wakeLock===l) wakeLock=null; });
    if(!want()) keepAwake();
  }).catch(()=>{}).finally(()=>{ wakeAsk=null; });
}
document.addEventListener("visibilitychange", keepAwake);
// Ticks, warm-up taps, the stopwatch and +/- set all bubble up through #view.
["change","click"].forEach(t=>document.getElementById("view").addEventListener(t, updateSetsBar));

// Light up whichever bottom-bar button matches the active tab. Separate from
// switchTab because renderView can redirect (body -> progress) after the button
// has already been set, and the Guide has no button at all.
function syncTabButtons(){
  document.querySelectorAll("#tabs button").forEach(function(x){ x.classList.toggle("active", x.dataset.tab===activeTab); });
  // A proposal changes what you are told to do next session, so it should be
  // visible without going looking for it. The border rides the Program tab
  // because that is where the change is accepted.
  const progTab=document.querySelector('#tabs button[data-tab="edit"]');
  if(progTab) progTab.classList.toggle("has-pending", pendingChanges().length>0);
}
// Switch section. Works even for views without a bottom-bar tab (the Guide,
// reached from Settings). skipCapture is used right after saving, when the
// draft has just been cleared on purpose.
// Where the Guide's Back button returns to - the tab it was opened from.
let guideFrom="home";
// Where each person's Session was scrolled to, so hopping to History mid-workout
// and back lands on the same exercise. Every other tab opens at the top - it used
// to keep the previous tab's scroll, which opened Progress at its bottom.
const sessionScroll={};
function switchTab(tab, skipCapture){
  if(!skipCapture) captureDraft();
  const from=activeTab;
  if(from==="log") sessionScroll[draftKey()]=window.scrollY;
  if(tab==="help" && activeTab!=="help") guideFrom=activeTab;
  activeTab=tab;
  syncTabButtons();
  renderView();
  if(tab!==from) window.scrollTo(0, tab==="log" ? (sessionScroll[draftKey()]||0) : 0);
}

// Preset account colours - hex values mirror the CSS vars in css/styles.css
// (--me/--partner/--sw-*) so charts + the theme-color meta tag (which Chart.js
// and <meta> need as raw hex, not var()) stay in step with the app's --brand.
const SWATCHES = {
  navy:{light:"#1e3a8a",dark:"#7d9bf5"}, purple:{light:"#7a1fe0",dark:"#b57cff"},
  teal:{light:"#0d7d72",dark:"#4fd8c9"}, rose:{light:"#be185d",dark:"#f472b6"},
  amber:{light:"#a15c00",dark:"#f2b84b"}, green:{light:"#15803d",dark:"#5fd88a"}
};
function swatchColor(key,dark){ const s=SWATCHES[key]||SWATCHES.navy; return dark?s.dark:s.light; }
// Renders/reads a single-select colour-swatch picker (.swatchpick, styled in
// css/styles.css). Shared by the Settings dialog and account creation.
// `takenKey` (the other account's colour, if any) is greyed out and unclickable
// so two accounts on one device can't end up visually indistinguishable.
function renderSwatchPicker(container, selected, takenKey){
  container.innerHTML = Object.keys(SWATCHES).map(function(k){
    const taken = takenKey && k===takenKey;
    return '<button type="button" data-c="'+k+'" class="'+(k===selected?"sel":"")+'"'
      + (taken?' disabled':'') + ' title="'+k.charAt(0).toUpperCase()+k.slice(1)+(taken?" (already used)":"")+'"></button>';
  }).join("");
}
function readSwatchPicker(container){ const b=container.querySelector("button.sel"); return b?b.dataset.c:"navy"; }
// Swatch key for a person by name, used to colour their "pill" badges throughout.
function personSwatch(name){ const i=state.people.indexOf(name); return (i>=0 && state.colors[i]) || "navy"; }
// First swatch key not equal to `excludeKey` - a sensible default pre-selection
// that never collides with the other account's colour.
function firstAvailableSwatch(excludeKey){
  const keys=Object.keys(SWATCHES);
  return keys.find(k=>k!==excludeKey) || keys[0];
}
function wireSwatchPicker(container){
  container.onclick=e=>{
    const b=e.target.closest("button"); if(!b || b.disabled) return;
    container.querySelectorAll("button").forEach(x=>x.classList.remove("sel"));
    b.classList.add("sel");
  };
}
// Address-bar / PWA chrome colour: active person's accent in light, app bg in dark.
function updateMeta(){
  const meta=document.querySelector('meta[name="theme-color"]');
  if(!meta) return;
  const dark=document.documentElement.getAttribute("data-theme")==="dark";
  meta.setAttribute("content", dark ? "#121417" : swatchColor(state.colors[state.activePerson],false));
}
function applyTheme(t){
  document.documentElement.setAttribute("data-theme", t);
  updateMeta();
  document.querySelectorAll("#themeSwitch [data-theme-pick]").forEach(b=>b.classList.toggle("active", b.dataset.themePick===t));
}
function initTheme(){
  let t=state.theme;
  if(t!=="light" && t!=="dark"){
    t=(window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches) ? "dark" : "light";
  }
  applyTheme(t);
}
function setTheme(next){
  if(next===document.documentElement.getAttribute("data-theme")) return;
  if(activeTab==="log") captureDraft(); // preserve unsaved entry across the re-render
  state.theme=next; save(); applyTheme(next);
  renderView(); // re-render so the themed chart + surfaces refresh
}
document.querySelectorAll("#themeSwitch [data-theme-pick]").forEach(b=>b.onclick=()=>setTheme(b.dataset.themePick));

curSession = sessionForDate(curDate) || curSession;
// Charts draw on canvas, so they don't inherit the page font from CSS.
if(window.Chart) Chart.defaults.font.family = '"Manrope",system-ui,sans-serif';
initTheme();
renderPeople();
renderView();
if(sbOn()) sbStart(); else autoSync(); // on open: pull the latest (partner's logs, coach notes) automatically
if(SETUP_HASH) setupReceive(SETUP_HASH);

// Ask the browser to protect this site's storage from automatic eviction under
// storage pressure - relevant for anyone not using cloud sync, since local data
// is the only copy. Best-effort; no UI, nothing to do if unsupported/denied.
if(navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(()=>{});

// Nudge toward a manual backup if it's been a long time (or never) since the
// last Export and there's actually something to lose. Delayed so it doesn't
// collide with the sync-status toast from autoSync() above.
// Skipped entirely when cloud sync is set up: every save already pushes a full
// copy to the GitHub store, so the data IS backed up off-device and the nudge
// was telling you to fix a problem you don't have.
setTimeout(function(){
  if(!state.logs || !state.logs.length) return;
  var sc=loadSync();
  if(sc.repo && sc.token) return;
  var last = state.lastExportAt ? new Date(state.lastExportAt).getTime() : 0;
  var daysSince = (Date.now()-last)/86400000;
  if(daysSince>30) toast("Haven't exported in a while - back up via the gear menu, Admin tab, Export");
}, 4000);

if("serviceWorker" in navigator){
  // Auto-apply new versions. sw.js calls skipWaiting()+clients.claim(), so a
  // freshly deployed version activates instead of waiting for every tab to
  // close; controllerchange then reloads the page so the phone actually runs
  // the new code (an installed PWA otherwise keeps stale JS in memory for
  // ages - which is why fixes seemed not to land). Guarded so the initial
  // claim on a first visit doesn't trigger a reload loop.
  let hadController = !!navigator.serviceWorker.controller, reloadingForUpdate=false;
  navigator.serviceWorker.addEventListener("controllerchange", ()=>{
    if(!hadController){ hadController=true; return; }
    if(reloadingForUpdate) return; reloadingForUpdate=true; window.location.reload();
  });
  window.addEventListener("load", ()=>{
    navigator.serviceWorker.register("sw.js").then(reg=>{ if(reg) reg.update(); });
  });
}
// Say whether the update the user just asked for actually changed anything.
// Runs on every load and returns immediately unless forceUpdate left its mark.
window.addEventListener("load", reportUpdateResult);

// The running app version: the newest shell cache, "tt-1.0" read as "1.0". Caches from before
// version numbers ("tt-v171") count as older than any numbered one.
function shellVersionKey(name){
  const m=/^tt-(\d+(?:\.\d+)*)$/.exec(name), legacy=/^tt-v(\d+)$/.exec(name);
  return m ? [1].concat(m[1].split(".").map(Number)) : legacy ? [0, +legacy[1]] : null;
}
function compareShellKeys(a, b){
  for(let i=0;i<Math.max(a.length,b.length);i++){
    const d=(a[i]||0)-(b[i]||0);
    if(d) return d;
  }
  return 0;
}
function shellVersion(){
  if(!window.caches) return Promise.resolve("");
  return caches.keys().then(keys=>{
    const v=keys.filter(k=>shellVersionKey(k)).sort((a,b)=>compareShellKeys(shellVersionKey(a), shellVersionKey(b)));
    return v.length ? v[v.length-1].slice(3) : "";
  }).catch(()=>"");
}
// Show it in Settings.
function showAppVersion(){
  const el=document.getElementById("appVersion"); if(!el) return;
  shellVersion().then(v=>{ el.textContent = v || "-"; });
}
// Updating drops the caches and reloads, which closes Settings either way - so
// from the outside, "there was nothing to update" and "you're now three versions
// newer" looked identical. The version we were on
// is stashed before the reload and compared to the one that comes back.
const UPDATE_FROM_KEY = "flLiveTracker_v1_updfrom";
// The new shell is cached by the service worker a moment after load, so asking
// once, immediately, would usually read "" and claim nothing happened. Poll until
// a version appears, then give up rather than hang.
function shellVersionWhenReady(tries){
  return shellVersion().then(v=>{
    if(v || tries<=0) return v;
    return new Promise(r=>setTimeout(r,400)).then(()=>shellVersionWhenReady(tries-1));
  });
}
function reportUpdateResult(){
  let was=null;
  try{ was=localStorage.getItem(UPDATE_FROM_KEY); localStorage.removeItem(UPDATE_FROM_KEY); }catch(e){ return; }
  if(was===null) return;                       // this load wasn't an update
  shellVersionWhenReady(12).then(now=>{
    let title, body;
    if(!now){
      title="Update finished";
      body="This browser doesn't expose a version to check against, so there's nothing to compare - but the app has been reloaded from the network.";
    }else if(now!==was && was){
      title="Updated";
      body="Updated "+was+" to "+now+".";
    }else if(!was){
      title="Updated";
      body="You're now on "+now+".";
    }else{
      title="Already up to date";
      body="You were already on "+now+" - nothing needed changing.";
    }
    showUpdateResult(title, body);
  });
}
// A dialog, not a toast: this arrives immediately after a reload, in among
// everything else that fires on load - the 30-day export nudge overwrote the
// toast during testing - and it's the answer to a question the user just asked,
// so it should wait to be dismissed rather than time out.
function showUpdateResult(title, body){
  const dlg=document.getElementById("updDlg");
  if(!dlg || !dlg.showModal){ toast(title); return; }
  document.getElementById("updTitle").textContent=title;
  document.getElementById("updBody").textContent=body;
  if(!dlg.open) dlg.showModal();
}
// Force the newest deployed version: drop the service worker + every cache, then
// reload from the network. This is the reliable escape hatch for an installed
// PWA that keeps serving stale files.
function forceUpdate(){
  const btn=document.getElementById("updateNow"); if(btn){ btn.disabled=true; btn.textContent="Updating…"; }
  const reload=()=>window.location.reload();
  // Read the version we're on before anything is deleted - it's read from the
  // caches this is about to drop, so the two can't run concurrently. "" is a real
  // answer (nothing cached yet); it's the key's presence, not its value, that
  // tells the reloaded page an update was asked for.
  shellVersion().then(v=>{
    try{ localStorage.setItem(UPDATE_FROM_KEY, v||""); }catch(e){}
    const jobs=[];
    if(navigator.serviceWorker && navigator.serviceWorker.getRegistrations)
      jobs.push(navigator.serviceWorker.getRegistrations().then(rs=>Promise.all(rs.map(r=>r.unregister()))));
    if(window.caches)
      jobs.push(caches.keys().then(ks=>Promise.all(ks.map(k=>caches.delete(k)))));
    return Promise.all(jobs);
  }).then(reload).catch(reload);
}
const updBtn=document.getElementById("updateNow");
if(updBtn) updBtn.onclick=forceUpdate;
