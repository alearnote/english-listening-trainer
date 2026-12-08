const express = require("express");
const path = require("path");
const WebSocket = require("ws");
const { createSpeechSynthesizer } = require("./lib/realtime-speech");
const { createToeicGenerator } = require("./lib/toeic-generation");
require("dotenv").config();

const app = express();
const PORT = process.env.PORT || 3000;
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;

app.use(express.json({ limit: "5mb" }));
app.use(express.static(path.join(__dirname, "public")));

function requireKey(req,res,next){if(!OPENAI_API_KEY)return res.status(500).json({error:"OPENAI_API_KEY が設定されていません。"});next();}
function outputText(data){if(typeof data.output_text==="string")return data.output_text;return(data.output||[]).flatMap(i=>i.content||[]).filter(i=>i.type==="output_text").map(i=>i.text||"").join("\n");}
function parseJson(text){return JSON.parse(String(text||"").replace(/^```json\s*/i,"").replace(/^```\s*/i,"").replace(/\s*```$/i,"").trim());}
async function generateJson(prompt){const r=await fetch("https://api.openai.com/v1/responses",{method:"POST",headers:{Authorization:`Bearer ${OPENAI_API_KEY}`,"Content-Type":"application/json"},body:JSON.stringify({model:"gpt-5.6-luna",input:prompt,reasoning:{effort:"none"}})});const data=await r.json();if(!r.ok)throw new Error(data.error?.message||"OpenAI API error");return parseJson(outputText(data));}

function answerIndex(q){const n=Number(q.answer_index);return Number.isInteger(n)&&n>=0&&n<=3?n:null;}
function validateQuestions(qs,expected){if(!Array.isArray(qs)||qs.length!==expected)throw new Error("問題の生成形式が不正でした。");for(const q of qs){if(!Array.isArray(q.options)||q.options.length!==4)throw new Error("選択肢の生成形式が不正でした。");const n=answerIndex(q);if(n===null)throw new Error("answer_index が不正です。");q.answer_index=n;}}
function hasJapanese(t){return/[\u3040-\u30ff\u3400-\u9fff]/u.test(String(t||""));}
function hasLatin(t){return/[A-Za-z]/.test(String(t||""));}
function normalizeWord(t){return String(t||"").trim().toLowerCase().replace(/[’']/g,"'").replace(/[^a-z0-9' -]/g,"").replace(/\s+/g," ").trim();}
function looksEnglish(t){const s=String(t||"").trim();return s&&hasLatin(s)&&!hasJapanese(s);}
function looksJapanese(t){const s=String(t||"").trim();return s&&hasJapanese(s);}

function validateVocabCandidate({rawQuestion,mode,expectedSource,recentSet,eligibleWeakSet,cooldownSet,selectedSet,masteredSet}){
  try{
    const q=rawQuestion||{};const prompt=String(q.prompt||"").trim(),context=String(q.context||"").trim(),word=String(q.word||"").trim(),meaning_ja=String(q.meaning_ja||"").trim(),explanation_ja=String(q.explanation_ja||"").trim();const options=Array.isArray(q.options)?q.options.map(x=>String(x||"").trim()):[];const key=normalizeWord(word),ai=answerIndex(q);
    if(!word||!key)throw new Error("word is empty");if(selectedSet.has(key))throw new Error(`duplicate in current set: ${word}`);if(masteredSet.has(key))throw new Error(`mastered word: ${word}`);if(options.length!==4||new Set(options.map(x=>x.toLowerCase())).size!==4)throw new Error("invalid options");if(ai===null)throw new Error("invalid answer_index");
    if(mode==="blank"){if((prompt.match(/_____/g)||[]).length!==1||!hasLatin(prompt)||hasJapanese(prompt))throw new Error("invalid blank prompt");if(!options.every(looksEnglish))throw new Error("blank options must be English");if(normalizeWord(options[ai])!==key)throw new Error("blank correct option mismatch");}
    if(mode==="en-ja"){if(!hasLatin(prompt)||hasJapanese(prompt)||normalizeWord(prompt)!==key)throw new Error("invalid en-ja prompt");if(!options.every(looksJapanese))throw new Error("en-ja options must be Japanese");}
    if(mode==="ja-en"){if(!hasJapanese(prompt))throw new Error("invalid ja-en prompt");if(!options.every(looksEnglish))throw new Error("ja-en options must be English");if(normalizeWord(options[ai])!==key)throw new Error("ja-en correct option mismatch");}
    if(expectedSource==="new"&&recentSet.has(key))throw new Error(`recent word: ${word}`);if(expectedSource==="review"&&(!eligibleWeakSet.has(key)||cooldownSet.has(key)))throw new Error(`review unavailable: ${word}`);
    return{ok:true,question:{prompt,context,options,answer_index:ai,word,meaning_ja,explanation_ja,source:expectedSource}};
  }catch(e){return{ok:false,reason:e.message};}
}

const LISTENING_RANDOM_CATEGORIES=[
  ["restaurant","restaurant, cafe, ordering food, or making a reservation"],["work","workplace, meeting, coworker, deadline, or office communication"],["shopping","shopping, returning an item, asking about a product, or paying"],["hotel","hotel, check-in, check-out, room request, or accommodation"],["school","school, class, studying, assignment, or campus life"],["health","health, pharmacy, clinic, appointment, or describing a minor symptom"],["home","home, household task, cooking, cleaning, or a small problem at home"],["friends","friends, making plans, changing plans, invitation, or social activity"],["phone","phone call, voicemail, message, or contacting someone"],["delivery","delivery, package, online order, receiving an item, or shipping"],["bank","banking, payment, ATM, bill, or simple financial service"],["event","event, concert, museum, movie, ticket, or public activity"],["travel","travel planning, sightseeing, airport, luggage, or tourist information"],["transport","public transportation, train, bus, taxi, station, or route"],["weather","weather, changing plans because of weather, or preparing for conditions"],["service","customer service, asking for help, making a request, or solving a service problem"],["appointment","appointment, schedule, rescheduling, or confirming a time"],["technology","computer, smartphone, internet, simple technical problem, or online service"],["neighborhood","neighborhood, local facility, asking for directions, or community activity"],["daily","ordinary daily life, errands, routine plans, or a small everyday decision"]
].map(([id,label])=>({id,label}));
let recentRandomCategories=[];
function chooseListeningCategory(){const blocked=new Set(recentRandomCategories.slice(-5));let c=LISTENING_RANDOM_CATEGORIES.filter(x=>!blocked.has(x.id));if(!c.length)c=LISTENING_RANDOM_CATEGORIES;const s=c[Math.floor(Math.random()*c.length)];recentRandomCategories=[...recentRandomCategories,s.id].slice(-20);return s;}

app.post("/api/listening",requireKey,async(req,res)=>{try{
  const mode=String(req.body.mode||"dictation"),level=String(req.body.level||"B1"),requestedTopic=String(req.body.topic||"Random"),length=String(req.body.length||"short");const recent=Array.isArray(req.body.recentListening)?req.body.recentListening.map(x=>String(x||"").trim()).filter(Boolean).slice(-20):[];const veryRecent=recent.slice(-5);let actualTopic=requestedTopic;let selected=null;if(requestedTopic.trim().toLowerCase()==="random"){selected=chooseListeningCategory();actualTopic=selected.label;}const lengthRule=length==="short"?"8-14 words":length==="medium"?"15-28 words":"29-50 words";const recentText=recent.length?recent.map((x,i)=>`${i+1}. ${x}`).join("\n"):"(none)";const recent5=veryRecent.length?veryRecent.map((x,i)=>`${i+1}. ${x}`).join("\n"):"(none)";
  const variety=`Actual scenario category: ${actualTopic}\nRecent exercises:\n${recentText}\nFive most recent:\n${recent5}\nRules: do not repeat the same underlying event, location+problem+goal+outcome, or communicative purpose. Missing a bus/train/subway all count as essentially the same scenario. Keep it natural and realistic. If Random, use the selected category but create a fresh situation.`;
  const prompt=mode==="mcq"?`Create ONE English listening comprehension exercise for a Japanese learner. CEFR ${level}. Length ${lengthRule}. ${variety}\nReturn ONLY JSON: {"sentence":"...","translation":"...","listening_tip":"...","scenario":"...","questions":[{"question":"...","options":["A","B","C","D"],"answer_index":0,"explanation_ja":"..."},{"question":"...","options":["A","B","C","D"],"answer_index":1,"explanation_ja":"..."},{"question":"...","options":["A","B","C","D"],"answer_index":2,"explanation_ja":"..."}]} Exactly 3 questions, 4 English options each, answers supported by audio, natural CEFR ${level}, no markdown.`:`Create ONE English listening exercise for a Japanese learner. CEFR ${level}. Length ${lengthRule}. ${variety}\nReturn ONLY JSON: {"sentence":"...","translation":"...","listening_tip":"...","scenario":"..."}. Natural useful CEFR ${level}, no markdown.`;
  let data,last;for(let i=0;i<2;i++){try{data=await generateJson(prompt);if(!data?.sentence)throw new Error("Listening英文が生成されませんでした。");if(mode==="mcq")validateQuestions(data.questions,3);break;}catch(e){data=null;last=e;}}
  if(!data)throw last||new Error("Listening問題の生成に失敗しました。");
  if(mode==="translation-mcq"){
    const translationPrompt=`You are creating a Japanese-translation multiple-choice listening quiz.
English audio script: ${JSON.stringify(data.sentence)}
Reference Japanese translation: ${JSON.stringify(data.translation)}
Return ONLY JSON {"options":["...","...","...","..."],"answer_index":0,"explanation_ja":"..."}.
Rules: Exactly FOUR distinct, natural Japanese translations. Exactly ONE is faithful to the entire English script; the other three must be plausible but clearly wrong in meaning (e.g. changed negation, time, actor, quantity, or intention). Do not include English in options. Keep each option similar in length. Explain the correct meaning and key contrast in Japanese. No markdown.`;
    let mcq=null,mcqError;
    for(let attempt=0;attempt<3;attempt++){
      try{
        const q=await generateJson(translationPrompt);
        if(!Array.isArray(q.options)||q.options.length!==4||new Set(q.options.map(x=>String(x).trim())).size!==4)throw new Error("日本語訳の選択肢が不正です。");
        const ai=answerIndex(q);
        if(ai===null)throw new Error("正解位置が不正です。");
        if(q.options.some(x=>!hasJapanese(String(x))))throw new Error("日本語以外の選択肢があります。");
        const order=[0,1,2,3];
        for(let i=3;i>0;i--){const k=Math.floor(Math.random()*(i+1));[order[i],order[k]]=[order[k],order[i]];}
        mcq={options:order.map(i=>String(q.options[i])),answer_index:order.indexOf(ai),explanation_ja:String(q.explanation_ja||"")};
        break;
      }catch(e){mcqError=e;}
    }
    if(!mcq)throw mcqError||new Error("日本語訳4択の生成に失敗しました。");
    data.translation_mcq=mcq;
  }
  res.json(data);
}catch(e){console.error(e);res.status(500).json({error:e.message||"問題作成に失敗しました。"});}});

const VOCAB_POOLS = {
  "A1": [
    "accept",
    "answer",
    "arrive",
    "ask",
    "beautiful",
    "begin",
    "believe",
    "borrow",
    "bring",
    "build",
    "busy",
    "buy",
    "call",
    "carry",
    "change",
    "cheap",
    "choose",
    "clean",
    "close",
    "cold",
    "come",
    "cook",
    "correct",
    "cost",
    "dance",
    "decide",
    "different",
    "difficult",
    "drink",
    "drive",
    "early",
    "easy",
    "eat",
    "enjoy",
    "expensive",
    "explain",
    "family",
    "fast",
    "favorite",
    "find",
    "finish",
    "food",
    "forget",
    "friend",
    "give",
    "good",
    "happy",
    "help",
    "important",
    "interesting",
    "invite",
    "kind",
    "know",
    "late",
    "learn",
    "leave",
    "listen",
    "live",
    "look",
    "love",
    "make",
    "meet",
    "need",
    "new",
    "open",
    "order",
    "pay",
    "play",
    "practice",
    "read",
    "remember",
    "repeat",
    "restaurant",
    "right",
    "run",
    "say",
    "school",
    "sell",
    "send",
    "shop",
    "short",
    "show",
    "slow",
    "small",
    "speak",
    "start",
    "stay",
    "stop",
    "study",
    "take",
    "talk",
    "teach",
    "tell",
    "think",
    "travel",
    "try",
    "understand",
    "use",
    "visit",
    "wait",
    "walk",
    "want",
    "watch",
    "work",
    "write",
    "wrong",
    "young",
    "above",
    "across",
    "action",
    "activity",
    "adult",
    "afternoon",
    "again",
    "age",
    "ago",
    "air",
    "airport",
    "all",
    "almost",
    "along",
    "always",
    "animal",
    "another",
    "anyone",
    "anything",
    "apartment",
    "apple",
    "area",
    "arm",
    "around",
    "art",
    "baby",
    "back",
    "bad",
    "bag",
    "bank",
    "bathroom",
    "beach",
    "because",
    "become",
    "bed",
    "bedroom",
    "before",
    "behind",
    "below",
    "best",
    "better",
    "bicycle",
    "big",
    "bird",
    "birthday",
    "black",
    "blue",
    "boat",
    "body",
    "book",
    "bottle",
    "box",
    "boy",
    "bread",
    "breakfast",
    "brother",
    "brown",
    "bus",
    "business",
    "cake",
    "camera",
    "car",
    "card",
    "cat",
    "chair",
    "child",
    "city",
    "class",
    "clock",
    "clothes",
    "coffee",
    "color",
    "computer",
    "country",
    "course",
    "cousin",
    "cup",
    "cut",
    "day",
    "dear",
    "desk",
    "dinner",
    "doctor",
    "dog",
    "door",
    "down",
    "draw",
    "dress",
    "east",
    "egg",
    "eight",
    "eleven",
    "evening",
    "every",
    "everyone",
    "everything",
    "example",
    "eye",
    "face",
    "far",
    "farm",
    "father",
    "feel",
    "few",
    "fifteen",
    "fifty",
    "film",
    "fine",
    "fire",
    "first",
    "fish",
    "five",
    "floor",
    "flower",
    "foot",
    "four",
    "free",
    "friday",
    "front",
    "fruit",
    "full",
    "fun",
    "game",
    "garden",
    "get",
    "girl",
    "glass",
    "go",
    "grandfather",
    "grandmother",
    "great",
    "green",
    "group",
    "grow",
    "guess",
    "guitar",
    "hair",
    "half",
    "hand",
    "happen",
    "hard",
    "have",
    "hear",
    "hello",
    "here",
    "high",
    "history",
    "hobby",
    "holiday",
    "home",
    "horse",
    "hospital",
    "hot",
    "hotel",
    "hour",
    "house",
    "how",
    "hundred",
    "hungry",
    "idea",
    "in",
    "inside",
    "interest",
    "internet",
    "job",
    "juice",
    "jump",
    "keep",
    "key",
    "kitchen",
    "lake",
    "language",
    "large",
    "last",
    "left",
    "leg",
    "lesson",
    "library",
    "light",
    "like",
    "line",
    "little",
    "long",
    "lunch",
    "man",
    "many",
    "map",
    "market",
    "meal",
    "milk",
    "minute",
    "monday",
    "money",
    "month",
    "morning",
    "mother",
    "mountain",
    "movie",
    "much",
    "music",
    "name",
    "near",
    "never",
    "next",
    "nice",
    "night",
    "nine",
    "nineteen",
    "ninety",
    "north",
    "number",
    "nurse",
    "office",
    "often",
    "old",
    "once",
    "one",
    "orange",
    "outside",
    "page",
    "paper",
    "parent",
    "park",
    "party",
    "pen",
    "people",
    "person",
    "phone",
    "photo",
    "picture",
    "place",
    "please",
    "police",
    "pool",
    "poor",
    "popular",
    "possible",
    "price",
    "problem",
    "question",
    "quick",
    "quiet",
    "radio",
    "ready",
    "red",
    "rice",
    "river",
    "road",
    "room",
    "sad",
    "saturday",
    "sea",
    "seat",
    "second",
    "see",
    "seven",
    "seventeen",
    "seventy",
    "sister",
    "six",
    "sixteen",
    "sixty",
    "sleep",
    "snow",
    "sometimes",
    "song",
    "soon",
    "south",
    "sport",
    "spring",
    "stand",
    "station",
    "store",
    "street",
    "strong",
    "student",
    "summer",
    "sunday",
    "swim",
    "table",
    "tall",
    "tea",
    "teacher",
    "ten",
    "tennis",
    "thank",
    "thing",
    "thirsty",
    "thirteen",
    "thirty",
    "three",
    "thursday",
    "ticket",
    "time",
    "tired",
    "today",
    "together",
    "tomorrow",
    "town",
    "train",
    "tree",
    "trip",
    "tuesday",
    "twelve",
    "twenty",
    "two",
    "uncle",
    "under",
    "vegetable",
    "very",
    "village",
    "wall",
    "warm",
    "water",
    "way",
    "wednesday",
    "week",
    "weekend",
    "well",
    "west",
    "white",
    "wife",
    "window",
    "winter",
    "woman",
    "word",
    "year",
    "yellow",
    "yes",
    "yesterday",
    "actor",
    "address",
    "airplane",
    "aunt",
    "autumn",
    "ball",
    "banana",
    "blanket",
    "building",
    "capital",
    "chicken",
    "chocolate",
    "cinema",
    "classroom",
    "coat",
    "cow",
    "customer",
    "daughter",
    "driver",
    "ear",
    "factory",
    "farmer",
    "football",
    "forest",
    "fork",
    "hat",
    "head",
    "husband",
    "island",
    "jacket",
    "letter",
    "machine",
    "mouse",
    "mouth",
    "museum",
    "newspaper",
    "paint",
    "pencil",
    "plane",
    "plant",
    "plate",
    "pocket",
    "potato",
    "at home",
    "at school",
    "at work",
    "in the morning",
    "in the afternoon",
    "in the evening",
    "at night",
    "on Monday",
    "on Tuesday",
    "on Wednesday",
    "on Thursday",
    "on Friday",
    "on Saturday",
    "on Sunday",
    "go home",
    "go shopping",
    "go swimming",
    "go running",
    "go walking",
    "go fishing",
    "go camping",
    "go skiing",
    "go to school",
    "go to work",
    "go to bed",
    "go to the park",
    "go to the beach",
    "go to the station",
    "come home",
    "come back",
    "sit down",
    "stand up",
    "get up",
    "wake up",
    "look at",
    "listen to",
    "talk to",
    "speak to",
    "wait for",
    "ask for",
    "pay for",
    "play soccer",
    "play tennis",
    "play baseball",
    "play basketball",
    "play the piano",
    "play the guitar",
    "watch TV",
    "watch a movie",
    "read a book",
    "read a newspaper",
    "have breakfast",
    "have lunch",
    "have dinner",
    "have a shower",
    "have a bath",
    "take a bus",
    "take a train",
    "take a taxi",
    "take a photo",
    "turn left",
    "turn right",
    "next to",
    "in front of",
    "under the table",
    "on the table",
    "a lot of",
    "a little",
    "a few",
    "every day",
    "every week",
    "every month",
    "every year",
    "how much",
    "how many",
    "what time",
    "what kind",
    "this morning",
    "this afternoon",
    "this evening",
    "right now",
    "of course",
    "thank you",
    "excuse me",
    "good morning",
    "good afternoon",
    "good evening",
    "good night",
    "see you",
    "take care",
    "welcome back",
    "happy birthday",
    "have fun",
    "world",
    "end",
    "main",
    "part",
    "put",
    "past",
    "low",
    "rain",
    "team",
    "soap",
    "copy",
    "middle",
    "life",
    "file",
    "size",
    "wide",
    "top",
    "pick",
    "sign",
    "gate",
    "baseball",
    "engine",
    "sale",
    "set",
    "drop",
    "ship",
    "unit",
    "online",
    "couple",
    "display",
    "cheese",
    "television",
    "tonight",
    "fill",
    "piece",
    "gas",
    "real",
    "title",
    "hold",
    "tub",
    "level",
    "join",
    "oil",
    "code",
    "downtown",
    "wish",
    "lose",
    "percent",
    "bit",
    "press",
    "act",
    "sort",
    "source",
    "running",
    "lower",
    "test",
    "ice",
    "rare",
    "bottom",
    "ski",
    "list",
    "skin",
    "space",
    "cover",
    "raise",
    "remove",
    "wear",
    "side",
    "soup",
    "hall",
    "gold",
    "cream",
    "boots",
    "metal",
    "vote",
    "law",
    "umbrellas",
    "king",
    "cell",
    "sheet",
    "huge",
    "pet",
    "spot",
    "ride",
    "knife",
    "view",
    "sun",
    "storm",
    "daily",
    "windows",
    "silver",
    "reply",
    "step",
    "text",
    "fix",
    "player",
    "dishes",
    "carpet",
    "flowers",
    "grades",
    "fog",
    "pickup",
    "diet",
    "shoe",
    "sight",
    "soil",
    "taste",
    "collar",
    "pound",
    "sugar",
    "mile",
    "suit",
    "land",
    "trail",
    "band",
    "load",
    "race",
    "wing",
    "coast",
    "leather",
    "vacuum",
    "sandy",
    "wood",
    "paragraph",
    "heat",
    "fly",
    "gym",
    "luggage",
    "fat",
    "roast",
    "host",
    "fee",
    "danger",
    "noon",
    "dry",
    "task",
    "audio",
    "voice",
    "sweater",
    "touch",
    "van",
    "style",
    "deep",
    "edge",
    "court",
    "campus",
    "mine",
    "excuse",
    "restroom",
    "leader",
    "guard",
    "post",
    "chip",
    "brush",
    "trash",
    "sweep",
    "sick",
    "hurry",
    "pizza",
    "heart",
    "jet",
    "bar",
    "tooth",
    "wash",
    "wet",
    "baggage",
    "soft",
    "bay",
    "rainbow",
    "cafe",
    "spray",
    "ring",
    "bowls",
    "fuel",
    "clerk",
    "grand",
    "frozen",
    "globe",
    "coins",
    "fries",
    "fresh",
    "fight",
    "ink",
    "novel",
    "self",
    "popcorn",
    "plastic",
    "oven",
    "lock",
    "kids",
    "stove",
    "subway",
    "stone",
    "thin",
    "toaster",
    "wind",
    "wheel",
    "flash",
    "flat",
    "foam",
    "flood",
    "elder",
    "odd",
    "phrase",
    "listening",
    "lecture",
    "illness",
    "painting",
    "physical",
    "input",
    "guide",
    "ideal",
    "honest",
    "opposite",
    "mild",
    "tool",
    "solid",
    "secret",
    "salad",
    "square",
    "shadow",
    "star",
    "proud",
    "search",
    "raw",
    "soda",
    "valley",
    "beauty",
    "upset",
    "camp",
    "bear",
    "trust",
    "bean",
    "bow",
    "weak",
    "glance",
    "artificial",
    "commuter",
    "continent",
    "founder",
    "depart",
    "permanent",
    "string",
    "toll",
    "loose",
    "neat",
    "plenty",
    "desire",
    "barn",
    "garbage",
    "portable",
    "blank",
    "pale",
    "removal",
    "eatery",
    "injury",
    "bride",
    "decent",
    "envelope",
    "script",
    "aloud",
    "journal",
    "petrol",
    "transit",
    "garment",
    "workday",
    "rural",
    "grain",
    "treat",
    "somewhere",
    "pleasure",
    "formerly",
    "sleek",
    "funny",
    "herb",
    "melt",
    "infant",
    "guilty",
    "harmful",
    "courage",
    "fur",
    "dull",
    "cheek",
    "treasure",
    "grave",
    "lung",
    "silly",
    "stupid",
    "burst",
    "pregnant",
    "genius",
    "shame",
    "yell",
    "keen",
    "appetite",
    "crop",
    "clue",
    "insect",
    "sum",
    "desert",
    "tongue",
    "suffer",
    "hunger",
    "plain",
    "tone",
    "fate",
    "fortune",
    "blink",
    "cave",
    "knot",
    "awful",
    "grin",
    "throat",
    "fellow",
    "bang",
    "palm",
    "sigh",
    "gaze",
    "fade",
    "whisper",
    "tiny",
    "traffic jam",
    "stir",
    "avenue",
    "cure",
    "beg",
    "hang",
    "stare",
    "quit",
    "blow",
    "cutlery",
    "pavement",
    "mend",
    "spouse",
    "fluid",
    "scold",
    "carve",
    "belly",
    "amid",
    "crawl",
    "oxygen",
    "sticky",
    "peel",
    "flip",
    "blaze",
    "bundle",
    "cape",
    "stiff",
    "faint",
    "shallow",
    "stadium",
    "cage",
    "rack",
    "copper",
    "bug",
    "damp",
    "bush",
    "dim",
    "thigh",
    "bull",
    "cab",
    "jar",
    "cliff",
    "flu",
    "alley",
    "heal",
    "fever",
    "hay",
    "backyard",
    "heap",
    "herd",
    "outfit",
    "horizon",
    "scent",
    "eyebrow",
    "sack",
    "lick",
    "chunk",
    "feather",
    "pat",
    "sole",
    "weed",
    "streak",
    "sleeve",
    "rib",
    "halfway",
    "pastime",
    "cemetery",
    "pasture",
    "rim",
    "chill",
    "lid",
    "sprinkle",
    "widow",
    "poke",
    "thread",
    "scar",
    "screw",
    "warmth",
    "shiny",
    "sneeze",
    "frown",
    "sob",
    "rubber",
    "sow",
    "spark",
    "marble",
    "swift",
    "torch",
    "cue",
    "twilight",
    "dock",
    "ward",
    "spit",
    "kneel",
    "bald",
    "beak",
    "blot",
    "brook",
    "broom",
    "canyon",
    "chilly",
    "cozy",
    "dew",
    "ditch",
    "dizzy",
    "fable",
    "faraway",
    "fling",
    "fuss",
    "fuzzy",
    "gateway",
    "gem",
    "graze",
    "lease",
    "blend",
    "greeting",
    "quest",
    "log",
    "quote",
    "path",
    "porch",
    "household",
    "entry",
    "grocery",
    "lab",
    "refrigerator",
    "shade",
    "arena",
    "kettle",
    "dirt",
    "crisp",
    "crowd",
    "flow",
    "ash",
    "upstairs",
    "scene",
    "bite",
    "faith",
    "feed",
    "debt",
    "timber",
    "query",
    "cupboard",
    "drawer",
    "charm",
    "vent",
    "ceiling",
    "proof",
    "slip",
    "ore",
    "pour",
    "pond",
    "crack",
    "iris",
    "purse",
    "wheat",
    "stain",
    "blame",
    "greet",
    "saving",
    "obey",
    "polish",
    "tie",
    "boost",
    "plug",
    "sew",
    "lean",
    "bond",
    "army",
    "mate",
    "lord",
    "weapon",
    "rebel",
    "crate",
    "bomb",
    "inlet",
    "heaven",
    "leap",
    "church",
    "palace",
    "prayer",
    "stem",
    "skid",
    "prey",
    "pulp",
    "flame",
    "aid",
    "pump",
    "row",
    "stick",
    "tale",
    "nod",
    "fold",
    "fetch",
    "bloom",
    "parcel",
    "site",
    "be able to",
    "let",
    "tip",
    "flyer"
  ],
  "A2": [
    "advice",
    "agree",
    "allow",
    "alone",
    "already",
    "appear",
    "appointment",
    "avoid",
    "careful",
    "certain",
    "chance",
    "comfortable",
    "communicate",
    "compare",
    "complain",
    "complete",
    "continue",
    "conversation",
    "crowded",
    "dangerous",
    "describe",
    "difference",
    "direction",
    "during",
    "environment",
    "especially",
    "event",
    "experience",
    "famous",
    "finally",
    "future",
    "healthy",
    "improve",
    "include",
    "information",
    "instead",
    "introduce",
    "journey",
    "local",
    "message",
    "mistake",
    "necessary",
    "notice",
    "opinion",
    "perhaps",
    "plan",
    "prefer",
    "prepare",
    "promise",
    "receive",
    "recommend",
    "repair",
    "return",
    "safe",
    "save",
    "seem",
    "share",
    "should",
    "simple",
    "spend",
    "suggest",
    "surprise",
    "traffic",
    "usual",
    "vacation",
    "weather",
    "without",
    "worry",
    "afraid",
    "available",
    "cancel",
    "care",
    "contact",
    "deliver",
    "discover",
    "enter",
    "excited",
    "friendly",
    "miss",
    "offer",
    "organize",
    "polite",
    "reason",
    "reserve",
    "schedule",
    "service",
    "special",
    "successful",
    "traditional",
    "useful",
    "visitor",
    "able",
    "abroad",
    "accident",
    "account",
    "after",
    "against",
    "ahead",
    "although",
    "amazing",
    "ambulance",
    "angry",
    "article",
    "artist",
    "attention",
    "away",
    "belong",
    "beside",
    "break",
    "bridge",
    "burn",
    "calm",
    "center",
    "century",
    "check",
    "choice",
    "climb",
    "cloud",
    "collect",
    "common",
    "company",
    "concert",
    "corner",
    "count",
    "countryside",
    "culture",
    "dark",
    "date",
    "dead",
    "dictionary",
    "each",
    "earth",
    "education",
    "else",
    "enough",
    "ever",
    "exam",
    "excellent",
    "except",
    "exercise",
    "festival",
    "flight",
    "follow",
    "foreign",
    "form",
    "gift",
    "glad",
    "ground",
    "heavy",
    "helpful",
    "hope",
    "however",
    "immediately",
    "interested",
    "later",
    "lovely",
    "lucky",
    "magazine",
    "mail",
    "match",
    "medicine",
    "modern",
    "moment",
    "move",
    "news",
    "note",
    "nothing",
    "ocean",
    "over",
    "own",
    "pair",
    "passenger",
    "present",
    "pretty",
    "probably",
    "public",
    "railway",
    "reach",
    "report",
    "round",
    "same",
    "science",
    "season",
    "since",
    "sing",
    "sky",
    "something",
    "still",
    "story",
    "straight",
    "strange",
    "subject",
    "suddenly",
    "sure",
    "temperature",
    "than",
    "theater",
    "turn",
    "until",
    "welcome",
    "while",
    "adventure",
    "album",
    "assistant",
    "bakery",
    "balcony",
    "battery",
    "bill",
    "booking",
    "broken",
    "campsite",
    "captain",
    "cartoon",
    "cash",
    "cashier",
    "cereal",
    "channel",
    "chef",
    "chess",
    "club",
    "coach",
    "college",
    "competition",
    "cooker",
    "diary",
    "discount",
    "dream",
    "elevator",
    "email",
    "entrance",
    "exhibition",
    "exit",
    "fair",
    "fridge",
    "garage",
    "geography",
    "glove",
    "guest",
    "haircut",
    "invitation",
    "keyboard",
    "lamp",
    "laptop",
    "laundry",
    "lift",
    "manager",
    "mirror",
    "mobile",
    "neighbor",
    "noise",
    "notebook",
    "package",
    "painter",
    "parking",
    "passport",
    "pharmacy",
    "picnic",
    "pillow",
    "platform",
    "postcard",
    "prize",
    "recipe",
    "receptionist",
    "reservation",
    "roommate",
    "route",
    "sandwich",
    "screen",
    "shelf",
    "shower",
    "suitcase",
    "supermarket",
    "swimming",
    "taxi",
    "toothbrush",
    "towel",
    "tourist",
    "umbrella",
    "uniform",
    "wallet",
    "washing",
    "website",
    "wedding",
    "weekday",
    "wheelchair",
    "ability",
    "active",
    "actually",
    "apologize",
    "argue",
    "attack",
    "catch",
    "distance",
    "manage",
    "look for",
    "look after",
    "look around",
    "look like",
    "look out",
    "look up",
    "pick up",
    "put on",
    "take off",
    "turn on",
    "turn off",
    "get on",
    "get off",
    "get in",
    "get out",
    "come in",
    "come out",
    "go out",
    "go away",
    "go back",
    "find out",
    "fill in",
    "fill out",
    "write down",
    "call back",
    "ask about",
    "talk about",
    "think about",
    "worry about",
    "look forward to",
    "be afraid of",
    "be interested in",
    "be good at",
    "be bad at",
    "be famous for",
    "be late for",
    "be ready for",
    "be different from",
    "be friendly to",
    "be kind to",
    "be careful with",
    "be worried about",
    "take care of",
    "take part in",
    "have a good time",
    "have a rest",
    "have a look",
    "make a mistake",
    "make a plan",
    "make a reservation",
    "make a phone call",
    "take a break",
    "take a trip",
    "take a walk",
    "take a seat",
    "catch a bus",
    "catch a train",
    "miss a bus",
    "miss a train",
    "on time",
    "in time",
    "for example",
    "for a while",
    "at first",
    "at last",
    "at the moment",
    "in the future",
    "in the past",
    "once a week",
    "twice a day",
    "by bus",
    "by train",
    "by car",
    "by bike",
    "on foot",
    "as soon as",
    "more than",
    "less than",
    "the same as",
    "each other",
    "one another",
    "something else",
    "somewhere else",
    "all over the world",
    "on the way",
    "in the end",
    "several",
    "sales",
    "quite",
    "board",
    "staff",
    "president",
    "system",
    "ad",
    "announcement",
    "program",
    "secretary",
    "university",
    "current",
    "project",
    "purchase",
    "major",
    "tour",
    "telephone",
    "memo",
    "product",
    "furniture",
    "truck",
    "golf",
    "extra",
    "contract",
    "lost",
    "thought",
    "previous",
    "software",
    "state",
    "fact",
    "human",
    "credit",
    "advertisement",
    "case",
    "wonderful",
    "vehicle",
    "Christmas",
    "serious",
    "power",
    "quickly",
    "charge",
    "diamond",
    "clear",
    "single",
    "fax",
    "refund",
    "director",
    "carefully",
    "bluetooth",
    "currently",
    "directly",
    "particular",
    "simply",
    "recently",
    "natural",
    "manual",
    "employee",
    "period",
    "field",
    "range",
    "western",
    "electric",
    "easily",
    "container",
    "mean",
    "clearly",
    "claim",
    "precious",
    "seldom",
    "final",
    "district",
    "region",
    "addition",
    "limited",
    "unique",
    "digital",
    "safety",
    "control",
    "salary",
    "fairly",
    "further",
    "spread",
    "concerned",
    "worker",
    "negative",
    "despite",
    "worth",
    "fewer",
    "degrees",
    "properly",
    "expense",
    "user",
    "million",
    "rate",
    "basic",
    "nearly",
    "section",
    "total",
    "original",
    "toward",
    "elementary",
    "award",
    "recycling",
    "monthly",
    "upcoming",
    "clothing",
    "former",
    "animals",
    "double",
    "entertainment",
    "sincerely",
    "cafeteria",
    "boring",
    "handle",
    "beyond",
    "terrible",
    "individual",
    "printer",
    "medium",
    "pleased",
    "ferry",
    "unable",
    "smoke",
    "details",
    "minimum",
    "perfect",
    "direct",
    "statement",
    "comfort",
    "worried",
    "microwave",
    "odor",
    "gain",
    "hire",
    "fail",
    "residents",
    "stock",
    "severe",
    "cheaper",
    "gather",
    "electronic",
    "automobile",
    "member",
    "instructions",
    "register",
    "inform",
    "nation",
    "sooner",
    "select",
    "generally",
    "license",
    "speed",
    "review",
    "eastern",
    "devices",
    "missing",
    "force",
    "rise",
    "bonus",
    "speech",
    "rest",
    "fall",
    "motorcycle",
    "base",
    "clay",
    "whole",
    "transfer",
    "alike",
    "committee",
    "regularly",
    "fantastic",
    "error",
    "recall",
    "record",
    "cruise",
    "senior",
    "relatively",
    "apparently",
    "annual",
    "electricity",
    "series",
    "shipment",
    "assistance",
    "sense",
    "payment",
    "length",
    "win",
    "assist",
    "brand",
    "anyway",
    "learning",
    "cleaner",
    "brochure",
    "rent",
    "absolutely",
    "inexpensive",
    "otherwise",
    "airline",
    "storage",
    "pressure",
    "normal",
    "private",
    "delicious",
    "sentence",
    "flavor",
    "dialog",
    "respect",
    "reasonable",
    "contain",
    "membership",
    "operate",
    "classical",
    "advanced",
    "agenda",
    "electronics",
    "earthquake",
    "technician",
    "attendant",
    "trade",
    "subscription",
    "adults",
    "departure",
    "shuttle",
    "confused",
    "measures",
    "honor",
    "freeway",
    "highway",
    "obvious",
    "immediate",
    "satellite",
    "expenses",
    "recording",
    "hygiene",
    "initial",
    "illegal",
    "replace",
    "expire",
    "percentage",
    "meaning",
    "approve",
    "content",
    "disappointed",
    "surface",
    "crew",
    "unlike",
    "accountant",
    "society",
    "supply",
    "solve",
    "boarding",
    "completion",
    "advise",
    "closely",
    "anniversary",
    "hearing",
    "profile",
    "impressive",
    "nature",
    "incredible",
    "quarter",
    "hiring",
    "equal",
    "portion",
    "instance",
    "premium",
    "aquarium",
    "rude",
    "rarely",
    "baker",
    "sailing",
    "writer",
    "refer",
    "slowly",
    "aisle",
    "atmosphere",
    "version",
    "waiter",
    "somewhat",
    "whatever",
    "certificate",
    "graduate",
    "embarrassed",
    "enthusiasm",
    "empty",
    "habits",
    "freezing",
    "examine",
    "conscious",
    "fitness",
    "fiction",
    "forecast",
    "division",
    "charts",
    "extreme",
    "everywhere",
    "elderly",
    "mathematics",
    "patients",
    "layers",
    "recycle",
    "instrument",
    "shelter",
    "invention",
    "publication",
    "itinerary",
    "layout",
    "maximum",
    "primary",
    "patience",
    "manner",
    "secure",
    "invest",
    "media",
    "stronger",
    "aircraft",
    "toxic",
    "urgent",
    "cabinet",
    "editor",
    "earn",
    "diving",
    "donate",
    "fascinating",
    "cooking",
    "feeling",
    "filters",
    "cargo",
    "custom",
    "declined",
    "caption",
    "dining",
    "coupons",
    "obviously",
    "patent",
    "interior",
    "intended",
    "infect",
    "manufacture",
    "logical",
    "mainly",
    "massive",
    "inconvenience",
    "linked",
    "grateful",
    "origin",
    "incorrect",
    "observe",
    "selection",
    "reject",
    "subscribe",
    "rough",
    "prepared",
    "shocked",
    "slight",
    "sharp",
    "technique",
    "reference",
    "strictly",
    "relative",
    "remedy",
    "regret",
    "sightseeing",
    "slightly",
    "principal",
    "substitute",
    "proceed",
    "property",
    "switch",
    "reflect",
    "scale",
    "preferred",
    "ridiculous",
    "remaining",
    "postpone",
    "sealed",
    "trained",
    "calculate",
    "valued",
    "charter",
    "cattle",
    "aggressive",
    "vintage",
    "worldwide",
    "topic",
    "aside",
    "visible",
    "volume",
    "understood",
    "younger",
    "charger",
    "towards",
    "acting",
    "accidentally",
    "applicant",
    "caution",
    "broadcast",
    "casual",
    "victim",
    "equity",
    "quotation",
    "pharmaceutical",
    "overhead",
    "illustrate",
    "consent",
    "scientific",
    "sturdy",
    "peninsula",
    "enthusiastic",
    "artistic",
    "supplement",
    "realistic",
    "wellness",
    "mammal",
    "interrupt",
    "statistics",
    "attire",
    "pharmacist",
    "aviation",
    "endorse",
    "handout",
    "monument",
    "documentary",
    "wearable",
    "retrieve",
    "malfunction",
    "inconsistent",
    "undesirable",
    "surgeon",
    "compliment",
    "custodian",
    "belongings",
    "validate",
    "tutorial",
    "reassure",
    "absent",
    "misunderstand",
    "outgoing",
    "redesign",
    "enrich",
    "truthful",
    "compose",
    "detour",
    "formally",
    "bulletin",
    "contemporary",
    "pottery",
    "literacy",
    "prescribe",
    "checkup",
    "sizable",
    "cavity",
    "stream",
    "enroll",
    "dormitory",
    "superb",
    "carpenter",
    "punctual",
    "spelling",
    "favor",
    "proximity",
    "urban",
    "interfere",
    "clarity",
    "conversion",
    "faulty",
    "lend",
    "discourage",
    "spectacular",
    "identical",
    "concrete",
    "weigh",
    "fertilizer",
    "versatile",
    "fortunate",
    "readable",
    "disposal",
    "supplementary",
    "cooperative",
    "settle",
    "entirely",
    "numerous",
    "vacancy",
    "attorney",
    "representation",
    "edit",
    "courtesy",
    "subtotal",
    "tableware",
    "clerical",
    "extent",
    "modification",
    "enclosure",
    "repeatedly",
    "catering",
    "meantime",
    "routinely",
    "appeal",
    "heritage",
    "diner",
    "occasional",
    "entertain",
    "portray",
    "respectively",
    "leisure",
    "legendary",
    "consist",
    "equally",
    "composition",
    "sensation",
    "impression",
    "territory",
    "staircase",
    "striking",
    "ultimately",
    "corresponding",
    "breakdown",
    "awkward",
    "criticism",
    "summarize",
    "noticeable",
    "impossible",
    "approximate",
    "stimulating",
    "reasoning",
    "trait",
    "mystery",
    "default",
    "liberty",
    "manageable",
    "assurance",
    "delicate",
    "complication",
    "complicate",
    "tolerate",
    "rainfall",
    "rapidly",
    "landfill",
    "pursue",
    "sanitary",
    "extract",
    "nourish",
    "drain",
    "suspect",
    "amateur",
    "esteem",
    "archive",
    "forum",
    "compatible",
    "conserve",
    "adjustment",
    "unplug",
    "tradition",
    "handcrafted",
    "acquaintance",
    "sharpen",
    "allowance",
    "intense",
    "alter",
    "impress",
    "translation",
    "ease",
    "readability",
    "fading",
    "exterior",
    "insulated",
    "combat",
    "adequately",
    "enlarge",
    "satisfactory",
    "transport",
    "lively",
    "sympathize",
    "sentiment",
    "diagnose",
    "emission",
    "modify",
    "constructive",
    "construct",
    "proficiency",
    "questionable",
    "instruct",
    "copyright",
    "dietary",
    "obstacle",
    "examination",
    "fortunately",
    "disabled",
    "appetizer",
    "leak",
    "insulation",
    "mainstream",
    "passion",
    "translate",
    "fare",
    "fragile",
    "vacant",
    "pledge",
    "wrap",
    "stack",
    "brilliant",
    "lifelong",
    "pitfall",
    "facilitator",
    "swiftly",
    "suburban",
    "prototype",
    "consideration",
    "excess",
    "synthetic",
    "mandatory",
    "ignore",
    "generosity",
    "alongside",
    "engaged",
    "sequence",
    "companion",
    "inferior",
    "similarity",
    "divorce",
    "element",
    "insist",
    "definite",
    "evident",
    "instinct",
    "desirable",
    "dialect",
    "collapse",
    "equality",
    "literary",
    "literature",
    "sensible",
    "physics",
    "substance",
    "narrow",
    "universal",
    "extraordinary",
    "unpleasant",
    "tragedy",
    "crime",
    "contrary",
    "pronunciation",
    "explosion",
    "destruction",
    "privilege",
    "virtue",
    "debate",
    "philosophy",
    "pursuit",
    "harmony",
    "compound",
    "intelligent",
    "roughly",
    "contrast",
    "cope",
    "funeral",
    "opponent",
    "ancestor",
    "absolute",
    "constant",
    "spiritual",
    "biological",
    "precisely",
    "mature",
    "evolve",
    "intimate",
    "behave",
    "anxiety",
    "uncomfortable",
    "impulse",
    "symptom",
    "minority",
    "merchant",
    "burden",
    "experiment",
    "occasionally",
    "affair",
    "servant",
    "suburb",
    "conduct",
    "voyage",
    "curious",
    "curiosity",
    "vocabulary",
    "phenomenon",
    "strict",
    "stranger",
    "invisible",
    "distinction",
    "ultimate",
    "sacrifice",
    "arise",
    "peculiar",
    "crisis",
    "unlikely",
    "distant",
    "meanwhile",
    "disagree",
    "dignity",
    "dependent",
    "affection",
    "struggle",
    "wander",
    "strain",
    "distinct",
    "peer",
    "voter",
    "somehow",
    "governor",
    "mere",
    "embrace",
    "tissue",
    "pupil",
    "readily",
    "surgery",
    "province",
    "discipline",
    "verbal",
    "remark",
    "multiple",
    "regardless",
    "relieve",
    "expose",
    "fascinate",
    "convert",
    "divide",
    "accuse",
    "exhaust",
    "criticize",
    "deny",
    "bind",
    "govern",
    "confront",
    "embarrass",
    "ruin",
    "spoil",
    "declare",
    "occupy",
    "possess",
    "surround",
    "overcome",
    "devise",
    "inspire",
    "isolate",
    "overlook",
    "absorb",
    "impose",
    "swallow",
    "cease",
    "scatter",
    "astonish",
    "grasp",
    "urge",
    "disturb",
    "trace",
    "neglect",
    "offend",
    "beneath",
    "oppose",
    "endure",
    "devote",
    "passage",
    "inhabitant",
    "trustworthy",
    "afterwards",
    "inclusive",
    "occupied",
    "knowledgeable",
    "considerate",
    "splendid",
    "doubtful",
    "proficient",
    "immense",
    "agreeable",
    "unpredictable",
    "timeline",
    "demanding",
    "beneficial",
    "freight",
    "neighboring",
    "situated",
    "minimal",
    "exhausted",
    "thrilled",
    "allowable",
    "informative",
    "compulsory",
    "designated",
    "entertaining",
    "permissible",
    "modest",
    "certified",
    "competent",
    "suited",
    "hourly",
    "unfavorable",
    "endangered",
    "preferable",
    "beforehand",
    "concise",
    "steep",
    "continuous",
    "suspicious",
    "inspiring",
    "countless",
    "unforeseen",
    "ambitious",
    "aboard",
    "voluntarily",
    "independently",
    "moderate",
    "concentrated",
    "informally",
    "intentionally",
    "ample",
    "voluntary",
    "dismiss",
    "oversee",
    "discontinued",
    "emerging",
    "scenic",
    "acclaimed",
    "delegate",
    "resistant",
    "applaud",
    "resemble",
    "hands-on",
    "plummet",
    "conform",
    "introductory",
    "lengthy",
    "misplace",
    "reunion",
    "terminate",
    "itemize",
    "occupancy",
    "coincidence",
    "credentials",
    "oversight",
    "turnaround",
    "apprentice",
    "depression",
    "intermission",
    "amenity",
    "exclusion",
    "momentum",
    "tenure",
    "revival",
    "subscriber",
    "conservation",
    "alternatively",
    "mutually",
    "scarcely",
    "rebuild",
    "detective",
    "sorrow",
    "spectacle",
    "carbohydrate",
    "exploration",
    "recipient",
    "elegant",
    "vanish",
    "gravity",
    "minimize",
    "acquaint",
    "boredom",
    "breadth",
    "diabetes",
    "parental",
    "glory",
    "conceal",
    "conductor",
    "unite",
    "courageous",
    "hostile",
    "instantly",
    "delightful",
    "sheer",
    "despise",
    "destiny",
    "immune",
    "exotic",
    "neutral",
    "biology",
    "progressive",
    "distress",
    "terrific",
    "dread",
    "tragic",
    "sympathy",
    "isolation",
    "syndrome",
    "forbidden",
    "eternal",
    "breeze",
    "uncertain",
    "dissolve",
    "fairness",
    "famine",
    "farewell",
    "crush",
    "feast",
    "fertile",
    "illusion",
    "anonymous",
    "flatter",
    "flourish",
    "fluent",
    "scramble",
    "sibling",
    "irony",
    "furnish",
    "persist",
    "gloomy",
    "fruitful",
    "glorious",
    "forgetful",
    "grieve",
    "mentally",
    "grim",
    "grind",
    "cheat",
    "groan",
    "exploit",
    "organism",
    "harmless",
    "hasten",
    "ecological",
    "honorable",
    "texture",
    "graceful",
    "impatient",
    "custody",
    "inhabit",
    "insure",
    "desperately",
    "compel",
    "inherit",
    "nasty",
    "shrink",
    "fierce",
    "magnificent",
    "majesty",
    "weaken",
    "unfair",
    "terrain",
    "deploy",
    "distract",
    "depressed",
    "migration",
    "misfortune",
    "invade",
    "classify",
    "informal",
    "well-being",
    "ecosystem",
    "glimpse",
    "omit",
    "onward",
    "mentor",
    "ornament",
    "oversleep",
    "overtake",
    "commodity",
    "likelihood",
    "perish",
    "pessimistic",
    "refuge",
    "steer",
    "intact",
    "thrive",
    "triumph",
    "conscience",
    "emotionally",
    "expedition",
    "remarkably",
    "brutal",
    "predator",
    "opt",
    "soar",
    "enact",
    "fraction",
    "roar",
    "robbery",
    "denial",
    "scarce",
    "undergraduate",
    "cruel",
    "snatch",
    "regain",
    "retreat",
    "molecule",
    "integrated",
    "startle",
    "fatigue",
    "stubborn",
    "disturbing",
    "magnetic",
    "summon",
    "mutter",
    "symphony",
    "riot",
    "tempt",
    "nutrient",
    "thermometer",
    "thorn",
    "uncover",
    "spine",
    "diplomat",
    "epidemic",
    "admirable",
    "fatal",
    "vigor",
    "trim",
    "vivid",
    "volcano",
    "feeble",
    "vow",
    "nationwide",
    "dictate",
    "wit",
    "naval",
    "astronaut",
    "astronomy",
    "betrayal",
    "blueprint",
    "bribe",
    "brighten",
    "brilliance",
    "chairperson",
    "coarse",
    "comet",
    "contentment",
    "councilor",
    "crouch",
    "deceit",
    "defy",
    "delicately",
    "digestion",
    "disturbance",
    "dreadful",
    "dullness",
    "dwelling",
    "earnestly",
    "endurance",
    "corrupt",
    "envious",
    "eternally",
    "exaggeration",
    "examiner",
    "excursion",
    "exhaustion",
    "federation",
    "fossil",
    "fulfillment",
    "gratitude",
    "digit",
    "inquire",
    "unclear",
    "deposit",
    "launch",
    "consumer",
    "housing",
    "hesitate",
    "outstanding",
    "historic",
    "organic",
    "comparable",
    "exhibitor",
    "install",
    "landscape",
    "vendor",
    "workplace",
    "designer",
    "praise",
    "verify",
    "orientation",
    "routine",
    "alternate",
    "virtual",
    "appearance",
    "provider",
    "reschedule",
    "boulevard",
    "attachment",
    "kitchenware",
    "critics",
    "impressed",
    "detergent",
    "activate",
    "scientist",
    "internship",
    "affordable",
    "relocate",
    "artwork",
    "congratulate",
    "talented",
    "institute",
    "athletic",
    "delighted",
    "exceptional",
    "critic",
    "residential",
    "unexpected",
    "loyal",
    "reminder",
    "track",
    "long-term",
    "pastry",
    "temple",
    "publisher",
    "outline",
    "reception",
    "incomplete",
    "temporarily",
    "closure",
    "donation",
    "neighborhood",
    "election",
    "inspiration",
    "ongoing",
    "curator",
    "draft",
    "faculty",
    "promptly",
    "attentive",
    "inquiry",
    "evenly",
    "stationery",
    "asset",
    "rapid",
    "preference",
    "combine",
    "wholesale",
    "outlet",
    "behalf",
    "native",
    "yield",
    "export",
    "faithfully",
    "primarily",
    "rubbish",
    "attach",
    "poll",
    "fabric",
    "souvenir",
    "minister",
    "income",
    "locate",
    "formula",
    "enclose",
    "quantity",
    "rebate",
    "nutrition",
    "shortage",
    "disappointment",
    "friendliness",
    "chemistry",
    "prescription",
    "fulfill",
    "qualify",
    "trial",
    "inspector",
    "recognize",
    "preservation",
    "supervise",
    "decade",
    "edition",
    "pedestrian",
    "residence",
    "refurbish",
    "equip",
    "compile",
    "assure",
    "walkway",
    "apology",
    "overwhelm",
    "debris",
    "cuisine",
    "childhood",
    "column",
    "lifetime",
    "rotate",
    "talent",
    "frequency",
    "presence",
    "sidewalk",
    "contributor",
    "leftover",
    "stimulate",
    "browse",
    "loosen",
    "admiration",
    "workforce",
    "commute",
    "confess",
    "résumé",
    "ladder",
    "takeoff",
    "lighthouse",
    "fountain",
    "withdraw",
    "expiration",
    "unload",
    "theme",
    "restore",
    "witness",
    "motivate",
    "motion",
    "investor",
    "tighten",
    "currency",
    "await",
    "transmit",
    "designate",
    "hydrogen",
    "portrait",
    "victory",
    "incident",
    "indicator",
    "marriage",
    "reckon",
    "prison",
    "administrator",
    "landlord",
    "stitch",
    "publish",
    "pretend",
    "depot",
    "spec",
    "trillion",
    "niche",
    "interface",
    "submit",
    "least",
    "clinic",
    "workshop",
    "board member",
    "features",
    "essay",
    "print",
    "interviewer",
    "creative",
    "confirmation"
  ],
  "B1": [
    "achieve",
    "adapt",
    "advantage",
    "afford",
    "announce",
    "apply",
    "arrange",
    "attend",
    "behavior",
    "benefit",
    "challenge",
    "complaint",
    "concern",
    "confirm",
    "consider",
    "contribute",
    "convenient",
    "decision",
    "delay",
    "depend",
    "develop",
    "disadvantage",
    "effective",
    "efficient",
    "encourage",
    "essential",
    "expect",
    "familiar",
    "flexible",
    "focus",
    "increase",
    "influence",
    "issue",
    "likely",
    "maintain",
    "opportunity",
    "participate",
    "perform",
    "permit",
    "prevent",
    "provide",
    "reduce",
    "refuse",
    "relate",
    "reliable",
    "request",
    "require",
    "respond",
    "responsible",
    "result",
    "risk",
    "satisfied",
    "separate",
    "solution",
    "specific",
    "support",
    "suppose",
    "survive",
    "temporary",
    "tend",
    "typical",
    "unusual",
    "valuable",
    "variety",
    "wonder",
    "aware",
    "balance",
    "career",
    "condition",
    "confident",
    "deal",
    "delivery",
    "detail",
    "discuss",
    "emergency",
    "equipment",
    "feedback",
    "goal",
    "habit",
    "knowledge",
    "method",
    "option",
    "patient",
    "policy",
    "process",
    "progress",
    "purpose",
    "quality",
    "recent",
    "relationship",
    "resource",
    "situation",
    "skill",
    "stress",
    "suitable",
    "treatment",
    "update",
    "willing",
    "adaptable",
    "accurate",
    "appropriate",
    "attitude",
    "average",
    "avoidance",
    "budget",
    "community",
    "deadline",
    "destination",
    "device",
    "difficulty",
    "encouragement",
    "exchange",
    "facility",
    "feature",
    "formal",
    "frequent",
    "general",
    "independent",
    "instruction",
    "intention",
    "item",
    "location",
    "medical",
    "ordinary",
    "performance",
    "positive",
    "practical",
    "professional",
    "reaction",
    "regular",
    "replacement",
    "requirement",
    "similar",
    "standard",
    "strength",
    "transportation",
    "absence",
    "academic",
    "actual",
    "advertise",
    "affect",
    "aim",
    "amount",
    "anxious",
    "arrival",
    "branch",
    "cause",
    "character",
    "connect",
    "create",
    "decrease",
    "demand",
    "design",
    "disease",
    "effort",
    "employ",
    "exact",
    "express",
    "growth",
    "health",
    "imagine",
    "interview",
    "matter",
    "measure",
    "mention",
    "mind",
    "object",
    "personal",
    "produce",
    "protect",
    "relation",
    "remain",
    "research",
    "role",
    "trouble",
    "value",
    "various",
    "volunteer",
    "access",
    "objective",
    "admire",
    "admit",
    "adopt",
    "advance",
    "agency",
    "agreement",
    "agriculture",
    "alarm",
    "alternative",
    "analysis",
    "application",
    "approach",
    "argument",
    "arrangement",
    "audience",
    "author",
    "background",
    "belief",
    "border",
    "campaign",
    "candidate",
    "characteristic",
    "climate",
    "colleague",
    "communication",
    "conclusion",
    "confidence",
    "consequence",
    "damage",
    "definition",
    "department",
    "description",
    "development",
    "discussion",
    "effect",
    "efficiency",
    "employment",
    "evidence",
    "expression",
    "failure",
    "finance",
    "freedom",
    "function",
    "improvement",
    "independence",
    "lifestyle",
    "limit",
    "management",
    "material",
    "memory",
    "necessity",
    "organization",
    "participant",
    "permission",
    "personality",
    "population",
    "position",
    "possibility",
    "preparation",
    "prevention",
    "production",
    "profession",
    "protection",
    "recommendation",
    "reduction",
    "refusal",
    "reliability",
    "responsibility",
    "accommodation",
    "achievement",
    "admission",
    "advertising",
    "capacity",
    "category",
    "contribution",
    "convenience",
    "explanation",
    "introduction",
    "movement",
    "response",
    "success",
    "suggestion",
    "type",
    "willingness",
    "deal with",
    "depend on",
    "belong to",
    "apply for",
    "prepare for",
    "focus on",
    "rely on",
    "agree with",
    "agree on",
    "apologize for",
    "complain about",
    "concentrate on",
    "participate in",
    "succeed in",
    "believe in",
    "care about",
    "care for",
    "suffer from",
    "recover from",
    "protect from",
    "prevent from",
    "provide with",
    "be responsible for",
    "be suitable for",
    "be available for",
    "be familiar with",
    "be similar to",
    "be related to",
    "be satisfied with",
    "be disappointed with",
    "be involved in",
    "be concerned about",
    "make sure",
    "make progress",
    "make an effort",
    "make a decision",
    "make a difference",
    "make sense",
    "make use of",
    "make contact with",
    "take advantage of",
    "take responsibility for",
    "take place",
    "take action",
    "take into consideration",
    "pay attention to",
    "keep in touch with",
    "keep track of",
    "keep calm",
    "keep quiet",
    "come up with",
    "find out about",
    "work out",
    "carry out",
    "set up",
    "give up",
    "pick out",
    "point out",
    "turn down",
    "turn out",
    "break down",
    "calm down",
    "slow down",
    "run out of",
    "get along with",
    "get used to",
    "get rid of",
    "look into",
    "as a result",
    "as a result of",
    "in addition",
    "in addition to",
    "in general",
    "in particular",
    "in fact",
    "in common",
    "in public",
    "in private",
    "on purpose",
    "by mistake",
    "by chance",
    "at least",
    "at most",
    "according to",
    "because of",
    "due to",
    "instead of",
    "even though",
    "even if",
    "as long as",
    "so that",
    "from time to time",
    "sooner or later",
    "no longer",
    "in charge of",
    "in favor of",
    "in need of",
    "in order to",
    "be aware of",
    "be capable of",
    "be willing to",
    "be likely to",
    "have trouble with",
    "have difficulty with",
    "have experience in",
    "within",
    "survey",
    "government",
    "throughout",
    "either",
    "industry",
    "financial",
    "security",
    "prior",
    "entire",
    "completely",
    "technology",
    "strike",
    "shipping",
    "conference",
    "virus",
    "union",
    "peace",
    "international",
    "forward",
    "construction",
    "extremely",
    "ancient",
    "unless",
    "legal",
    "hardly",
    "insurance",
    "lobby",
    "warranty",
    "whether",
    "data",
    "highly",
    "billboard",
    "resume",
    "eventually",
    "requirements",
    "representative",
    "grant",
    "chain",
    "profits",
    "involved",
    "commercial",
    "reduced",
    "regarding",
    "network",
    "aspects",
    "automation",
    "loan",
    "firm",
    "labor",
    "coverage",
    "national",
    "northern",
    "capable",
    "technical",
    "profit",
    "term",
    "energy",
    "programming",
    "invented",
    "volunteers",
    "superior",
    "floods",
    "operating",
    "manufacturer",
    "compete",
    "supplier",
    "lack",
    "retirement",
    "basis",
    "association",
    "purchasing",
    "administrative",
    "economic",
    "enclosed",
    "greatly",
    "applicants",
    "eligible",
    "ordering",
    "attract",
    "colleagues",
    "therefore",
    "connected",
    "specifically",
    "operation",
    "powerful",
    "educational",
    "occurred",
    "figures",
    "quarterly",
    "efficiently",
    "lawyer",
    "marketing",
    "social",
    "terminal",
    "conclude",
    "duties",
    "attendance",
    "renovation",
    "engineering",
    "disaster",
    "status",
    "intent",
    "qualified",
    "latter",
    "favorable",
    "seminar",
    "detailed",
    "procedures",
    "recognition",
    "investment",
    "exhibit",
    "chemical",
    "ceremony",
    "communities",
    "complaints",
    "automated",
    "attached",
    "candidates",
    "distribute",
    "functionality",
    "essentially",
    "moreover",
    "leading",
    "reputation",
    "operators",
    "estate",
    "methods",
    "virtually",
    "specifications",
    "exclusive",
    "popularity",
    "machinery",
    "funding",
    "programmers",
    "networks",
    "merely",
    "publications",
    "mechanical",
    "archives",
    "secretarial",
    "altogether",
    "agencies",
    "accurately",
    "assembly",
    "concerning",
    "equipped",
    "employers",
    "estimated",
    "chairman",
    "defects",
    "deliberately",
    "expanding",
    "productivity",
    "investors",
    "improvements",
    "personnel",
    "overseas",
    "sensitive",
    "merchandise",
    "warehouse",
    "surplus",
    "authorities",
    "techniques",
    "widely",
    "adapted",
    "specialized",
    "supervised",
    "supervisor",
    "banking",
    "tremendous",
    "firsthand",
    "chemicals",
    "conducted",
    "frequently",
    "enormous",
    "carbon",
    "concealed",
    "consult",
    "creation",
    "dynasty",
    "contributions",
    "employer",
    "extend",
    "medieval",
    "persuade",
    "malfunctioning",
    "peak",
    "networked",
    "necessarily",
    "obsession",
    "openly",
    "namely",
    "thorough",
    "settlement",
    "predicted",
    "scheme",
    "relying",
    "restrictions",
    "strategies",
    "programmer",
    "severely",
    "adjoining",
    "architectural",
    "trustees",
    "arid",
    "bulk",
    "arrangements",
    "billion",
    "breeding",
    "acid",
    "beliefs",
    "cultivate",
    "prerequisite",
    "occupation",
    "continual",
    "drastically",
    "forthcoming",
    "rational",
    "intellectual",
    "unemployment",
    "originate",
    "refugee",
    "persuasive",
    "intensive",
    "consolidate",
    "monetary",
    "drainage",
    "paycheck",
    "devoted",
    "expedite",
    "inattentive",
    "overbook",
    "handicraft",
    "orient",
    "colossal",
    "mineral",
    "unveil",
    "harmonize",
    "inaugurate",
    "objection",
    "excerpt",
    "critically",
    "counsel",
    "dissatisfaction",
    "worsen",
    "violation",
    "fusion",
    "flair",
    "giveaway",
    "prudent",
    "optimize",
    "strengthen",
    "cost-effective",
    "superiority",
    "unavoidable",
    "usability",
    "angular",
    "demolition",
    "precision",
    "punctuality",
    "withstand",
    "waterproof",
    "solely",
    "waiver",
    "industry-wide",
    "legally",
    "prohibited",
    "unpublished",
    "preceding",
    "deserving",
    "breathtaking",
    "furthermore",
    "biweekly",
    "enforcement",
    "cutting-edge",
    "rigidly",
    "ambassador",
    "compost",
    "assault",
    "literally",
    "recession",
    "mortgage",
    "presidential",
    "deficit",
    "racial",
    "psychologist",
    "colony",
    "supreme",
    "emperor",
    "atomic",
    "primitive",
    "ritual",
    "scholar",
    "revolution",
    "nuclear",
    "immigrant",
    "senator",
    "senate",
    "commissioner",
    "depress",
    "suppress",
    "imitate",
    "simultaneous",
    "municipal",
    "legible",
    "unanimous",
    "ceremonial",
    "utmost",
    "distinguished",
    "instrumental",
    "comprehend",
    "dilute",
    "reminisce",
    "waive",
    "prosperous",
    "interim",
    "surrender",
    "sympathetic",
    "realm",
    "metaphor",
    "entity",
    "arithmetic",
    "cathedral",
    "nominee",
    "inmate",
    "courtroom",
    "conquest",
    "cunning",
    "vaccine",
    "declaration",
    "secular",
    "verdict",
    "practitioner",
    "statistical",
    "protocol",
    "monarch",
    "stimulus",
    "obedience",
    "artifact",
    "oriental",
    "slavery",
    "demographic",
    "legislator",
    "prefecture",
    "conception",
    "feminist",
    "provincial",
    "tolerance",
    "peasant",
    "statesman",
    "confession",
    "substantially",
    "devastating",
    "accusation",
    "hazard",
    "comical",
    "ascent",
    "electron",
    "voucher",
    "processor",
    "relocation",
    "notification",
    "coworker",
    "promotional",
    "mission",
    "recruit",
    "showcase",
    "qualification",
    "retailer",
    "sector",
    "exporter",
    "competence",
    "external",
    "downside",
    "venture",
    "applicable",
    "outage",
    "referral",
    "questionnaire",
    "accomplishment",
    "verification",
    "enterprise",
    "engagement",
    "determination",
    "administer",
    "payroll",
    "revise",
    "premise",
    "appraisal",
    "clearance",
    "turnover",
    "tactics",
    "borrowing",
    "conveniently",
    "congratulation",
    "implied",
    "official",
    "implemented",
    "sculpture",
    "reported",
    "placid",
    "luncheon",
    "directory",
    "trend",
    "thoroughly",
    "laboratory",
    "regional",
    "botanical",
    "assign",
    "inconvenient",
    "preserve",
    "annually",
    "vacate",
    "potentially",
    "specification",
    "conservative",
    "transaction",
    "effectively",
    "expectation",
    "marine",
    "commission",
    "dedicate",
    "fund-raising",
    "calculation",
    "collaborate",
    "disruption",
    "supervision",
    "utopia",
    "comprehension",
    "optics",
    "addendum",
    "prohibit",
    "inspect",
    "foresee",
    "appoint",
    "relief",
    "transact",
    "abolish",
    "suspend",
    "paperwork",
    "initiate",
    "disregard",
    "affiliate",
    "clutter",
    "inflation",
    "equation",
    "dividend",
    "consolidation",
    "intelligence",
    "arrest",
    "termination",
    "defeat",
    "variance",
    "profitability",
    "clause",
    "stockholder",
    "trademark",
    "layoff",
    "accountancy",
    "allegation",
    "underlie",
    "between a and b",
    "accounting",
    "cooperate",
    "inspection",
    "invoice",
    "retail",
    "loyalty",
    "billing",
    "banquet",
    "venue",
    "auditorium",
    "mentoring",
    "complimentary"
  ],
  "B2": [
    "accomplish",
    "acknowledge",
    "adequate",
    "anticipate",
    "apparent",
    "assess",
    "assume",
    "attempt",
    "awareness",
    "circumstance",
    "commit",
    "complex",
    "considerable",
    "consistent",
    "constraint",
    "consume",
    "controversial",
    "convince",
    "crucial",
    "decline",
    "demonstrate",
    "determine",
    "distinguish",
    "emphasize",
    "enable",
    "encounter",
    "ensure",
    "establish",
    "evaluate",
    "exception",
    "expand",
    "factor",
    "fundamental",
    "generate",
    "impact",
    "implement",
    "imply",
    "indicate",
    "inevitable",
    "interpret",
    "justify",
    "negotiate",
    "obtain",
    "occur",
    "perceive",
    "perspective",
    "potential",
    "predict",
    "priority",
    "procedure",
    "promote",
    "propose",
    "prospect",
    "react",
    "recover",
    "regard",
    "regulate",
    "relevant",
    "resolve",
    "restrict",
    "significant",
    "strategy",
    "substantial",
    "sufficient",
    "tendency",
    "transform",
    "valid",
    "vary",
    "widespread",
    "allocate",
    "ambiguous",
    "analyze",
    "assumption",
    "attribute",
    "compensate",
    "component",
    "comprehensive",
    "concentrate",
    "conventional",
    "coordinate",
    "criteria",
    "derive",
    "dispute",
    "diverse",
    "domestic",
    "eliminate",
    "enhance",
    "ethical",
    "exceed",
    "exclude",
    "explicit",
    "framework",
    "guarantee",
    "highlight",
    "identify",
    "incentive",
    "insight",
    "integrate",
    "interact",
    "internal",
    "investigate",
    "outcome",
    "overall",
    "precise",
    "principle",
    "proportion",
    "reinforce",
    "reluctant",
    "retain",
    "scope",
    "shift",
    "stable",
    "undertake",
    "viable",
    "abstract",
    "accompany",
    "acquire",
    "adjust",
    "advocate",
    "barrier",
    "clarify",
    "define",
    "estimate",
    "involve",
    "parameter",
    "reveal",
    "acceptable",
    "accountability",
    "accumulation",
    "adaptation",
    "administration",
    "adoption",
    "allocation",
    "ambiguity",
    "ambition",
    "analogy",
    "anticipation",
    "appreciation",
    "assessment",
    "authority",
    "boundary",
    "capability",
    "collaboration",
    "combination",
    "commitment",
    "comparison",
    "compensation",
    "complexity",
    "compliance",
    "concentration",
    "concept",
    "configuration",
    "consistency",
    "consultation",
    "consumption",
    "context",
    "controversy",
    "convention",
    "cooperation",
    "coordination",
    "criterion",
    "demonstration",
    "distribution",
    "diversity",
    "emphasis",
    "enhancement",
    "establishment",
    "estimation",
    "evaluation",
    "expenditure",
    "expertise",
    "exposure",
    "extension",
    "flexibility",
    "formulation",
    "foundation",
    "generation",
    "hypothesis",
    "identification",
    "implication",
    "implementation",
    "incidence",
    "indication",
    "inequality",
    "infrastructure",
    "initiative",
    "innovation",
    "institution",
    "integration",
    "interaction",
    "interpretation",
    "intervention",
    "investigation",
    "involvement",
    "justification",
    "limitation",
    "mechanism",
    "negotiation",
    "observation",
    "participation",
    "perception",
    "prediction",
    "probability",
    "projection",
    "promotion",
    "provision",
    "recovery",
    "regulation",
    "relevance",
    "resolution",
    "retention",
    "revelation",
    "significance",
    "stability",
    "structure",
    "substitution",
    "sustainability",
    "transformation",
    "transition",
    "validity",
    "variation",
    "additional",
    "aggregate",
    "amendment",
    "appreciate",
    "arbitrary",
    "assignment",
    "compatibility",
    "expansion",
    "restriction",
    "demand on",
    "demand for",
    "increase in",
    "decrease in",
    "rise in",
    "fall in",
    "effect on",
    "impact on",
    "influence on",
    "pressure on",
    "emphasis on",
    "access to",
    "approach to",
    "solution to",
    "response to",
    "reaction to",
    "attitude toward",
    "attitude to",
    "responsibility for",
    "requirement for",
    "reason for",
    "need for",
    "opportunity for",
    "potential for",
    "capacity for",
    "relationship between",
    "difference between",
    "distinction between",
    "connection with",
    "contact with",
    "experience with",
    "difficulty with",
    "contribute to",
    "lead to",
    "result in",
    "result from",
    "stem from",
    "account for",
    "consist of",
    "consist in",
    "cope with",
    "comply with",
    "adapt to",
    "adjust to",
    "respond to",
    "refer to",
    "object to",
    "engage in",
    "specialize in",
    "invest in",
    "benefit from",
    "derive from",
    "distinguish from",
    "depend upon",
    "rely upon",
    "insist on",
    "interfere with",
    "associate with",
    "compare with",
    "base on",
    "impose on",
    "be based on",
    "be associated with",
    "be linked to",
    "be exposed to",
    "be subject to",
    "be opposed to",
    "be committed to",
    "be entitled to",
    "be dependent on",
    "be independent of",
    "take into account",
    "take for granted",
    "take effect",
    "take priority",
    "draw attention to",
    "raise awareness of",
    "meet a demand",
    "meet a requirement",
    "play a role in",
    "pose a threat to",
    "pose a challenge to",
    "reach a conclusion",
    "reach an agreement",
    "reach a decision",
    "come to a conclusion",
    "come to an agreement",
    "in terms of",
    "in contrast to",
    "in response to",
    "in relation to",
    "with regard to",
    "with respect to",
    "in accordance with",
    "on behalf of",
    "in the light of",
    "in view of",
    "to some extent",
    "to a large extent",
    "by means of",
    "in the long run",
    "in the short term",
    "in the meantime",
    "under pressure",
    "under control",
    "under consideration",
    "editorial",
    "corporation",
    "approximately",
    "executive",
    "industrial",
    "majority",
    "maintenance",
    "organizational",
    "economy",
    "nevertheless",
    "political",
    "proposal",
    "global",
    "manufacturing",
    "corporate",
    "confidential",
    "inventory",
    "extensive",
    "profitable",
    "institutions",
    "consequently",
    "exclusively",
    "competitive",
    "optimum",
    "commercially",
    "comply",
    "transmission",
    "authorized",
    "psychological",
    "portfolio",
    "calculations",
    "mechanization",
    "negotiations",
    "assumptions",
    "clientele",
    "destructive",
    "evolution",
    "aptitude",
    "inadvertently",
    "replicate",
    "thereby",
    "reimbursement",
    "capabilities",
    "utilize",
    "adversely",
    "bankrupt",
    "authorization",
    "susceptible",
    "nonrefundable",
    "superintendent",
    "reconfiguration",
    "pediatric",
    "dentistry",
    "unanticipated",
    "conservatively",
    "civilization",
    "correspondent",
    "undoubtedly",
    "overwhelming",
    "parliament",
    "prestigious",
    "inclement",
    "sophisticated",
    "revolutionary",
    "negotiable",
    "understaffed",
    "commemorate",
    "deprive",
    "revert",
    "pertain",
    "diversify",
    "deplete",
    "speculate",
    "solicit",
    "rectify",
    "procrastinate",
    "subside",
    "outweigh",
    "liaison",
    "theoretical",
    "diplomatic",
    "apparatus",
    "capitalism",
    "alleged",
    "statute",
    "conspiracy",
    "execution",
    "manipulate",
    "subsidy",
    "legislature",
    "confrontation",
    "jurisdiction",
    "mortality",
    "philosophical",
    "theological",
    "surveillance",
    "plaintiff",
    "architecture",
    "economics",
    "headquarters",
    "revenue",
    "valuation",
    "obligation",
    "shareholder",
    "subsidiary",
    "sustainable",
    "troubleshooting",
    "renowned",
    "keynote",
    "audit",
    "spokesperson",
    "multinational",
    "ordinance",
    "ownership",
    "acquisition",
    "apprenticeship",
    "consortium",
    "treasury",
    "procurement",
    "lawsuit",
    "liability",
    "restructure",
    "constitution",
    "regulator",
    "memorandum",
    "breach",
    "consignment",
    "takeover",
    "bankruptcy",
    "cashflow",
    "creditor",
    "depreciation",
    "insurer",
    "overdraft",
    "outsource",
    "arbitrator",
    "equities",
    "allege",
    "orientate",
    "solvent",
    "merger",
    "culinary",
    "periodical"
  ],
  "C1": [
    "alleviate",
    "ambivalent",
    "articulate",
    "assert",
    "attain",
    "coherent",
    "compelling",
    "concede",
    "contemplate",
    "contradict",
    "convey",
    "correspond",
    "credible",
    "cumulative",
    "deem",
    "deteriorate",
    "diminish",
    "disclose",
    "discrepancy",
    "elaborate",
    "elicit",
    "empirical",
    "encompass",
    "entail",
    "equivalent",
    "exacerbate",
    "feasible",
    "foster",
    "genuine",
    "inherent",
    "inhibit",
    "innovative",
    "integral",
    "intervene",
    "intricate",
    "invoke",
    "legitimate",
    "marginal",
    "mitigate",
    "notion",
    "overlap",
    "paradox",
    "plausible",
    "preliminary",
    "presume",
    "prevail",
    "profound",
    "prompt",
    "reconcile",
    "refine",
    "reluctance",
    "rigorous",
    "robust",
    "scrutinize",
    "subsequent",
    "subtle",
    "sustain",
    "tentative",
    "trigger",
    "underlying",
    "undermine",
    "unprecedented",
    "vulnerable",
    "whereas",
    "abundant",
    "adjacent",
    "anomaly",
    "autonomous",
    "bias",
    "coincide",
    "complement",
    "comprise",
    "conceive",
    "concurrent",
    "confine",
    "consensus",
    "constitute",
    "contingent",
    "counterpart",
    "deduce",
    "deviate",
    "discrete",
    "distort",
    "embed",
    "emerge",
    "facilitate",
    "fluctuate",
    "formulate",
    "hierarchy",
    "implicit",
    "incorporate",
    "induce",
    "infer",
    "mediate",
    "negligible",
    "offset",
    "persistent",
    "predominant",
    "provisional",
    "reciprocal",
    "resilient",
    "restrain",
    "subordinate",
    "synthesize",
    "threshold",
    "undergo",
    "abandon",
    "conflict",
    "delineate",
    "abstraction",
    "accommodate",
    "accumulate",
    "autonomy",
    "abrupt",
    "abundance",
    "accelerate",
    "accessible",
    "acclaim",
    "acute",
    "adherence",
    "adverse",
    "affinity",
    "aftermath",
    "alliance",
    "analogous",
    "applicability",
    "apprehension",
    "aspiration",
    "assertive",
    "authentic",
    "benchmark",
    "compromise",
    "conceptual",
    "contingency",
    "correlation",
    "deliberate",
    "dependency",
    "deviation",
    "dilemma",
    "discrimination",
    "displacement",
    "distinctive",
    "eligibility",
    "entitlement",
    "friction",
    "ideology",
    "inclination",
    "induction",
    "inference",
    "integrity",
    "intermediate",
    "intrinsic",
    "legitimacy",
    "methodology",
    "paradigm",
    "proposition",
    "resilience",
    "scrutiny",
    "spectrum",
    "substantive",
    "succession",
    "synthesis",
    "trajectory",
    "transparency",
    "variable",
    "vulnerability",
    "articulation",
    "assertion",
    "attribution",
    "coherence",
    "concession",
    "conceptualization",
    "contradiction",
    "credibility",
    "deduction",
    "delineation",
    "distortion",
    "elaboration",
    "emergence",
    "equivalence",
    "ethics",
    "exacerbation",
    "facilitation",
    "feasibility",
    "fluctuation",
    "inhibition",
    "marginality",
    "mitigation",
    "persistence",
    "plausibility",
    "prevalence",
    "reconciliation",
    "rigor",
    "variability",
    "give rise to",
    "shed light on",
    "draw a distinction between",
    "place emphasis on",
    "place a burden on",
    "take precedence over",
    "take issue with",
    "take exception to",
    "take account of",
    "take stock of",
    "take the view that",
    "play a crucial role in",
    "play a significant role in",
    "be conducive to",
    "be contingent on",
    "be indicative of",
    "be inherent in",
    "be integral to",
    "be compatible with",
    "be consistent with",
    "be comparable to",
    "be equivalent to",
    "be susceptible to",
    "be vulnerable to",
    "be attributable to",
    "be characterized by",
    "be accompanied by",
    "be derived from",
    "be premised on",
    "be predicated on",
    "be constrained by",
    "be exempt from",
    "be inclined to",
    "account for a large proportion of",
    "give an account of",
    "come under scrutiny",
    "come under pressure",
    "come into effect",
    "come into conflict with",
    "come to terms with",
    "bring about",
    "bring into question",
    "bring to light",
    "call for",
    "call into question",
    "call attention to",
    "put forward",
    "put into perspective",
    "put at risk",
    "set out",
    "set forth",
    "set aside",
    "set a precedent",
    "carry implications for",
    "have implications for",
    "have a bearing on",
    "have a tendency to",
    "lend support to",
    "lend itself to",
    "pave the way for",
    "pose a significant challenge to",
    "pose a serious threat to",
    "in the absence of",
    "in the presence of",
    "in the context of",
    "in the course of",
    "in the wake of",
    "in the face of",
    "in conjunction with",
    "in line with",
    "in keeping with",
    "for the sake of",
    "for the purpose of",
    "on the grounds that",
    "on the assumption that",
    "to a considerable extent",
    "to a certain extent",
    "from the standpoint of",
    "from the perspective of",
    "with the exception of",
    "with the intention of",
    "proprietor",
    "statutory",
    "deterioration",
    "consequential",
    "exert",
    "diversification",
    "perennial",
    "legislation",
    "regime",
    "speculation",
    "entrepreneur",
    "lucrative",
    "antitrust",
    "theology",
    "judicial",
    "sovereignty",
    "meticulously",
    "incur",
    "conglomerate",
    "remuneration",
    "indemnity",
    "arbitration",
    "convergence",
    "diligence",
    "pursuant",
    "insolvency",
    "brokerage",
    "liquidity",
    "receivables",
    "synergy",
    "deregulation",
    "capitalisation",
    "appraisee",
    "demerger",
    "accession",
    "privatization",
    "speculator",
    "underwrite",
    "liquidate"
  ],
  "C2": [
    "abstruse",
    "acquiesce",
    "ameliorate",
    "anomalous",
    "antithesis",
    "appease",
    "arduous",
    "austere",
    "circumspect",
    "coalesce",
    "conundrum",
    "corroborate",
    "deference",
    "denounce",
    "disseminate",
    "dubious",
    "eclectic",
    "elusive",
    "equivocal",
    "exemplify",
    "extrapolate",
    "fastidious",
    "fortuitous",
    "futile",
    "germane",
    "impede",
    "impeccable",
    "inadvertent",
    "incongruous",
    "indispensable",
    "ineffable",
    "intransigent",
    "lucid",
    "meticulous",
    "nuance",
    "obfuscate",
    "ostensibly",
    "perfunctory",
    "pragmatic",
    "prolific",
    "rebut",
    "reciprocate",
    "relinquish",
    "repudiate",
    "salient",
    "sporadic",
    "superfluous",
    "tenacious",
    "ubiquitous",
    "vindicate",
    "volatile",
    "ambivalence",
    "brevity",
    "caveat",
    "clandestine",
    "complacent",
    "conscientious",
    "contentious",
    "cryptic",
    "debilitate",
    "detrimental",
    "didactic",
    "dispassionate",
    "eccentric",
    "emulate",
    "enigma",
    "ephemeral",
    "exhaustive",
    "flagrant",
    "frivolous",
    "idiosyncratic",
    "imminent",
    "incisive",
    "incompatible",
    "incontrovertible",
    "indiscriminate",
    "insidious",
    "intrepid",
    "juxtapose",
    "lethargic",
    "magnanimous",
    "mundane",
    "obstinate",
    "pervasive",
    "quintessential",
    "recalcitrant",
    "redundant",
    "resolute",
    "reticent",
    "sagacious",
    "skeptical",
    "stagnant",
    "succinct",
    "tacit",
    "transient",
    "unequivocal",
    "vicarious",
    "wary",
    "debilitated",
    "exemplary",
    "aberration",
    "abeyance",
    "abjure",
    "abrogate",
    "accede",
    "acquiescence",
    "adulation",
    "aesthetic",
    "aggrandize",
    "altruistic",
    "anachronism",
    "antipathy",
    "apocryphal",
    "arcane",
    "assiduous",
    "avarice",
    "bellicose",
    "cacophony",
    "candor",
    "capricious",
    "catharsis",
    "caustic",
    "cogent",
    "complacency",
    "conciliatory",
    "confluence",
    "conjecture",
    "contrite",
    "convoluted",
    "corroboration",
    "credence",
    "cursory",
    "dearth",
    "deleterious",
    "demarcate",
    "deride",
    "desultory",
    "dichotomy",
    "diffident",
    "disingenuous",
    "dissonance",
    "dogmatic",
    "eclecticism",
    "effrontery",
    "enigmatic",
    "epiphany",
    "equivocation",
    "esoteric",
    "euphemism",
    "exculpate",
    "exigency",
    "extol",
    "fallacious",
    "fastidiousness",
    "fervent",
    "florid",
    "fortitude",
    "fortuitousness",
    "garrulous",
    "hegemony",
    "hubris",
    "iconoclast",
    "immutable",
    "impasse",
    "implacable",
    "incongruity",
    "indolent",
    "inexorable",
    "ingenuous",
    "insipid",
    "invective",
    "laconic",
    "magnanimity",
    "mendacious",
    "meticulousness",
    "mollify",
    "nebulous",
    "obdurate",
    "obfuscation",
    "onerous",
    "orthodoxy",
    "ostensible",
    "parochial",
    "paucity",
    "pedantic",
    "penchant",
    "perfidious",
    "pernicious",
    "perspicacious",
    "platitude",
    "polemic",
    "portent",
    "prevaricate",
    "prodigious",
    "propensity",
    "quixotic",
    "rancor",
    "recalcitrance",
    "reticence",
    "sagacity",
    "sanguine",
    "scrupulous",
    "sophistry",
    "spurious",
    "taciturn",
    "temerity",
    "tenuous",
    "tirade",
    "trenchant",
    "vacillate",
    "veracity",
    "verbose",
    "vociferous",
    "aberrant",
    "abstemious",
    "acerbic",
    "acquiescent",
    "adroit",
    "allegory",
    "allusion",
    "amalgamate",
    "amorphous",
    "anathema",
    "ancillary",
    "antecedent",
    "aphorism",
    "apocrypha",
    "apposite",
    "archetype",
    "assiduity",
    "bellicosity",
    "bombastic",
    "cacophonous",
    "caprice",
    "cathartic",
    "circumspection",
    "cogency",
    "complacence",
    "contentiousness",
    "contrition",
    "convolution",
    "deleteriousness",
    "dichotomous",
    "diffidence",
    "disingenuousness",
    "euphemistic",
    "exculpatory",
    "exigent",
    "fallacy",
    "garrulity",
    "iconoclastic",
    "ineffability",
    "inexorability",
    "laconicism",
    "magnanimousness",
    "mendacity",
    "nebulousness",
    "obduracy",
    "obfuscatory",
    "parochialism",
    "pedantry",
    "perfidy",
    "perniciousness",
    "perspicacity",
    "platitudinous",
    "polemical",
    "prevarication",
    "prodigality",
    "quixoticism",
    "rancorous",
    "recalcitrancy",
    "sagaciousness",
    "sanguinity",
    "scrupulosity",
    "sophistic",
    "spuriousness",
    "taciturnity",
    "tenuousness",
    "trenchantly",
    "veracious",
    "verbosity",
    "vociferousness",
    "be at odds with",
    "be tantamount to",
    "be emblematic of",
    "be devoid of",
    "be fraught with",
    "be germane to",
    "be commensurate with",
    "be incumbent on",
    "be inimical to",
    "be predicated upon",
    "be symptomatic of",
    "be antithetical to",
    "be synonymous with",
    "be amenable to",
    "be cognizant of",
    "lend credence to",
    "give credence to",
    "call into doubt",
    "run counter to",
    "fly in the face of",
    "fall short of",
    "come to fruition",
    "come to pass",
    "come to the fore",
    "bring to bear",
    "bear testimony to",
    "bear resemblance to",
    "cast doubt on",
    "cast light on",
    "cast a shadow over",
    "draw upon",
    "draw on",
    "draw inference from",
    "take umbrage at",
    "hold sway over",
    "hold true for",
    "hold in abeyance",
    "make a case for",
    "make allowances for",
    "make light of",
    "pay lip service to",
    "pay heed to",
    "pay tribute to",
    "lay the groundwork for",
    "set in motion",
    "set the stage for",
    "strike a balance between",
    "strike a chord with",
    "turn a blind eye to",
    "turn a deaf ear to",
    "at the expense of",
    "at the behest of",
    "at the discretion of",
    "in the event of",
    "in the aftermath of",
    "in the realm of",
    "in the guise of",
    "in the vicinity of",
    "in lieu of",
    "in tandem with",
    "in deference to",
    "with a view to",
    "with a view toward",
    "with impunity",
    "for all intents and purposes",
    "by and large",
    "to all intents and purposes",
    "to that end",
    "on the face of it",
    "on the verge of",
    "under the auspices of",
    "under the guise of",
    "beyond the scope of",
    "beyond the realm of",
    "wearability",
    "vanguard",
    "foray"
  ]
};

function answerIndexSafe(q){
  return answerIndex(q);
}
function looksJapaneseOption(t){
  return looksJapanese(t);
}
function looksEnglishOption(t){
  return looksEnglish(t);
}

// CEFR pool policy:
// Each word belongs to only ONE level.
// A2 excludes A1, B1 excludes A1/A2, B2 excludes A1/A2/B1, etc.
// Therefore selecting B1 draws only from the B1 pool, not from easier-level pools.
app.post("/api/vocabulary",requireKey,async(req,res)=>{try{
  const level=String(req.body.level||"B1");
  const topic=String(req.body.topic||"Daily conversation");
  const mode=String(req.body.mode||"en-ja");

  if(!["en-ja","ja-en","blank"].includes(mode)){
    throw new Error("Vocabularyの出題形式が不正です。");
  }

  const count=Math.max(5,Math.min(30,Number(req.body.count)||10));
  const optionCount=Number(req.body.optionCount)===6?6:4;
  const weakFocus=req.body.weakFocus===true;

  // recentWords は「これまで出題した単語」の履歴として扱う。
  // ブラウザ側では最大1000語保存する。
  const seenWords=Array.isArray(req.body.recentWords)
    ? req.body.recentWords.map(x=>String(x||"").trim()).filter(Boolean).slice(-1000)
    : [];

  const weakWords=Array.isArray(req.body.weakWords)
    ? req.body.weakWords.map(x=>({
        word:String(x?.word||"").trim(),
        meaning_ja:String(x?.meaning_ja||"").trim(),
        count:Number(x?.count||1),
        correctStreak:Number(x?.correctStreak||0)
      })).filter(x=>x.word).slice(0,100)
    : [];

  const masteredWords=Array.isArray(req.body.masteredWords)
    ? req.body.masteredWords.map(x=>String(x||"").trim()).filter(Boolean).slice(-1000)
    : [];

  const seenSet=new Set(seenWords.map(normalizeWord));
  const masteredSet=new Set(masteredWords.map(normalizeWord));
  const recentCooldownSet=new Set(seenWords.slice(-30).map(normalizeWord));

  // 通常時は苦手復習を約20%。苦手対策ONでは、苦手語を問題数いっぱいまで優先する。
  // 苦手対策ONでは直近出題済みでも復習対象にできる。
  const eligibleWeak=weakWords
    .filter(x=>{
      const raw=String(x.word||"").trim();
      const key=normalizeWord(raw);
      return /^[A-Za-z][A-Za-z' -]*$/.test(raw) &&
        key &&
        !masteredSet.has(key) &&
        (weakFocus || !recentCooldownSet.has(key));
    })
    .sort((a,b)=>(b.count||0)-(a.count||0));

  const desiredReview=weakFocus
    ? Math.min(count,eligibleWeak.length)
    : Math.min(Math.round(count*.2),eligibleWeak.length);
  const reviewTargets=eligibleWeak.slice(0,desiredReview).map(x=>({
    word:x.word,
    source:"review",
    meaning_ja:x.meaning_ja||""
  }));

  const selectedKeys=new Set(reviewTargets.map(x=>normalizeWord(x.word)));
  const levelPool=Array.isArray(VOCAB_POOLS[level])?VOCAB_POOLS[level]:VOCAB_POOLS.B1;

  // まず「一度も出ていない単語」だけから選ぶ。
  let unseenPool=levelPool.filter(word=>{
    const key=normalizeWord(word);
    return key &&
      !seenSet.has(key) &&
      !masteredSet.has(key) &&
      !selectedKeys.has(key);
  });

  // 毎回同じ順にならないようシャッフル。
  for(let i=unseenPool.length-1;i>0;i--){
    const j=Math.floor(Math.random()*(i+1));
    [unseenPool[i],unseenPool[j]]=[unseenPool[j],unseenPool[i]];
  }

  const neededNew=count-reviewTargets.length;
  const newTargets=[];

  for(const word of unseenPool){
    if(newTargets.length>=neededNew)break;
    newTargets.push({word,source:"new",meaning_ja:""});
    selectedKeys.add(normalizeWord(word));
  }

  // 未出題プールが尽きた場合だけ、過去語を再利用する。
  // ただし mastered と直近30語は除外する。
  if(newTargets.length<neededNew){
    let fallback=levelPool.filter(word=>{
      const key=normalizeWord(word);
      return key &&
        !masteredSet.has(key) &&
        !recentCooldownSet.has(key) &&
        !selectedKeys.has(key);
    });

    for(let i=fallback.length-1;i>0;i--){
      const j=Math.floor(Math.random()*(i+1));
      [fallback[i],fallback[j]]=[fallback[j],fallback[i]];
    }

    for(const word of fallback){
      if(newTargets.length>=neededNew)break;
      newTargets.push({word,source:"recycle",meaning_ja:""});
      selectedKeys.add(normalizeWord(word));
    }
  }

  const targets=[...reviewTargets,...newTargets].filter(x =>
    /^[A-Za-z][A-Za-z' -]*$/.test(String(x.word || "").trim())
  );

  if(targets.length<count){
    throw new Error(
      `利用できる単語プールが不足しています。${targets.length}/${count}問まで準備できました。`
    );
  }

  // AIには「単語を選ばせない」。
  // サーバーが決めた target word or phrases について問題文・選択肢・例文だけ作らせる。
  const targetText=targets.map((x,i)=>
    `${i+1}. ${x.word}${x.meaning_ja?` | known Japanese meaning: ${x.meaning_ja}`:""}`
  ).join("\n");

  const modeRule=mode==="blank"
    ? `MODE blank:
- prompt: one natural English sentence containing exactly one _____
- options: exactly ${optionCount} English words/short phrases
- correct option must be exactly the target word or phrase
- word: exactly the target word or phrase or phrase
- meaning_ja: natural Japanese meaning
- context: empty string`
    : mode==="ja-en"
    ? `MODE ja-en:
- prompt: natural Japanese meaning of the target word or phrase
- options: exactly ${optionCount} English words/short phrases
- correct option must be exactly the target word or phrase
- word: exactly the target word or phrase or phrase
- meaning_ja: natural Japanese meaning
- context: one natural English example sentence containing the target word or phrase`
    : `MODE en-ja:
- prompt: exactly the target English word or phrase/phrase
- options: exactly ${optionCount} Japanese meanings
- correct option is the natural Japanese meaning of the target
- word: exactly the target word or phrase or phrase
- meaning_ja: natural Japanese meaning
- context: one natural English example sentence containing the target word or phrase`;

  async function generateFor(targetSubset){
    const subsetText=targetSubset.map((x,i)=>
      `${i+1}. ${x.word}${x.meaning_ja?` | known Japanese meaning: ${x.meaning_ja}`:""}`
    ).join("\n");

    const prompt=`Create vocabulary questions for a Japanese learner.

CEFR: ${level}
Topic for example sentences and distractors: ${topic}

IMPORTANT:
The server has ALREADY selected the target word or phrases.
DO NOT choose or replace target vocabulary.
Each target may be either ONE English word or a fixed multi-word expression such as a phrasal verb, prepositional combination, collocation, or idiom.
DO NOT shorten, expand, or replace the assigned target. Use it exactly as provided.
Create exactly ONE question for EACH target below, in the SAME ORDER.

TARGETS:
${subsetText}

${modeRule}

Return ONLY valid JSON:
{"questions":[{"prompt":"...","context":"...","options":[${Array(optionCount).fill('"…"').join(",")}],"answer_index":0,"word":"exact target","meaning_ja":"...","explanation_ja":"short Japanese explanation"}]}

Rules:
- exactly ${targetSubset.length} questions
- exactly ${optionCount} options each
- word must exactly match its assigned target
- no duplicate options
- CEFR-appropriate explanations
- context is only an example shown AFTER answering; it must not redefine the word's only acceptable meaning
- no markdown
- no text outside JSON`;

    const data=await generateJson(prompt);
    return Array.isArray(data.questions)?data.questions:[];
  }

  function validateExact(raw,target){
    if(!raw||typeof raw!=="object")return null;

    const word=String(raw.word||"").trim();
    if(normalizeWord(word)!==normalizeWord(target.word))return null;

    const prompt=String(raw.prompt||"").trim();
    const context=String(raw.context||"").trim();
    const meaningJa=String(raw.meaning_ja||"").trim();
    const explanationJa=String(raw.explanation_ja||"").trim();
    const options=Array.isArray(raw.options)?raw.options.map(x=>String(x||"").trim()):[];
    const parsedAnswerIndex=Number(raw.answer_index);
    const answerIndex=Number.isInteger(parsedAnswerIndex)&&parsedAnswerIndex>=0&&parsedAnswerIndex<optionCount?parsedAnswerIndex:null;

    if(options.length!==optionCount||options.some(x=>!x)||new Set(options.map(x=>x.toLowerCase())).size!==optionCount||answerIndex===null){
      return null;
    }

    if(mode==="en-ja"){
      if(normalizeWord(prompt)!==normalizeWord(target.word))return null;
      if(!options.every(looksJapaneseOption))return null;
    }

    if(mode==="ja-en"){
      if(!hasJapanese(prompt))return null;
      if(!options.every(looksEnglishOption))return null;
      if(normalizeWord(options[answerIndex])!==normalizeWord(target.word))return null;
    }

    if(mode==="blank"){
      if((prompt.match(/_____/g)||[]).length!==1)return null;
      if(!hasLatin(prompt)||hasJapanese(prompt))return null;
      if(!options.every(looksEnglishOption))return null;
      if(normalizeWord(options[answerIndex])!==normalizeWord(target.word))return null;
    }

    return {
      prompt,
      context,
      options,
      answer_index:answerIndex,
      word:target.word,
      meaning_ja:meaningJa||target.meaning_ja||"",
      explanation_ja:explanationJa,
      source:target.source
    };
  }

  const resultByKey=new Map();

  // 20〜30問でも一度のAI生成は最大10問に分割する。
  // これにより長いJSON出力による失敗を減らす。
  const batchSize=10;
  const targetBatches=[];
  for(let i=0;i<targets.length;i+=batchSize){
    targetBatches.push(targets.slice(i,i+batchSize));
  }

  for(let batchIndex=0;batchIndex<targetBatches.length;batchIndex++){
    const batchTargets=targetBatches[batchIndex];

    // まずこのバッチをまとめて生成。
    try{
      const raw=await generateFor(batchTargets);
      for(let i=0;i<Math.min(raw.length,batchTargets.length);i++){
        const q=validateExact(raw[i],batchTargets[i]);
        if(q)resultByKey.set(normalizeWord(batchTargets[i].word),q);
      }
    }catch(e){
      console.warn(`Vocabulary batch ${batchIndex+1}/${targetBatches.length} failed:`,e.message);
    }

    // このバッチの不足分だけ最大3回リトライ。
    // missing は常に最大10件なので、どのAI呼び出しも最大10問。
    for(let round=0;round<3;round++){
      const missing=batchTargets.filter(
        x=>!resultByKey.has(normalizeWord(x.word))
      );
      if(!missing.length)break;

      try{
        const raw=await generateFor(missing);
        for(let i=0;i<Math.min(raw.length,missing.length);i++){
          const q=validateExact(raw[i],missing[i]);
          if(q)resultByKey.set(normalizeWord(missing[i].word),q);
        }
      }catch(e){
        console.warn(
          `Vocabulary batch ${batchIndex+1} refill ${round+1} failed:`,
          e.message
        );
      }
    }
  }

  const final=targets
    .map(x=>resultByKey.get(normalizeWord(x.word)))
    .filter(Boolean);

  if(final.length<count){
    throw new Error(
      `問題生成に失敗しました。${final.length}/${count}問まで作成できました。もう一度お試しください。`
    );
  }

  // 復習問題の位置が固定されないよう最後にシャッフル。
  for(let i=final.length-1;i>0;i--){
    const j=Math.floor(Math.random()*(i+1));
    [final[i],final[j]]=[final[j],final[i]];
  }

  res.json({
    questions:final,
    pool_info:{
      level,
      unseen_remaining:Math.max(0,unseenPool.length-newTargets.filter(x=>x.source==="new").length),
      review_count:reviewTargets.length,
      new_count:newTargets.filter(x=>x.source==="new").length,
      recycled_count:newTargets.filter(x=>x.source==="recycle").length,
      generation_batch_size:10,
      generation_batches:Math.ceil(count/10)
    }
  });

}catch(e){
  console.error(e);
  res.status(500).json({error:e.message||"単語問題の作成に失敗しました。"});
}});

app.post("/api/vocabulary-check",requireKey,async(req,res)=>{try{
  const mode=String(req.body.mode||""),prompt=String(req.body.prompt||""),context=String(req.body.context||""),word=String(req.body.word||""),meaningJa=String(req.body.meaning_ja||""),userAnswer=String(req.body.userAnswer||"").trim();if(!["en-ja","ja-en","blank"].includes(mode))return res.status(400).json({error:"Vocabularyの出題形式が不正です。"});if(!userAnswer)return res.status(400).json({error:"回答が入力されていません。"});
  const rule=mode==="en-ja"?`
The learner saw an English word or phrase and answered in Japanese.

Judge ONLY whether the learner's Japanese answer is a legitimate dictionary meaning
or natural Japanese translation of the target English word or phrase or phrase.

IMPORTANT:
- Ignore the example sentence and Context completely.
- Do not require the meaning used in the example sentence.
- If the learner gives ANY common, established dictionary meaning of the target word or phrase or phrase, mark it correct.
- Accept natural Japanese synonyms and paraphrases.
- Reject only meanings that are genuinely not meanings of the target word or phrase or phrase.
`:mode==="ja-en"?`
The learner saw a Japanese meaning and answered in English.

Judge ONLY whether the English answer is a legitimate translation of the displayed Japanese prompt.

IMPORTANT:
- Ignore the example sentence and Context completely.
- Accept genuinely equivalent English words or phrases.
- Minor spelling errors may be accepted only if the intended word is unmistakable and no different word is created.
`:`The learner filled an English sentence blank. For blank mode only, use the sentence context. Accept an alternative only if it fits this exact sentence naturally, grammatically and semantically.`;

  const gradingContext=(mode==="blank")?(context||"(none)"):"(IGNORE CONTEXT FOR THIS MODE)";
  const p=`Grade one vocabulary answer. Mode: ${mode}. Prompt: ${prompt}. Context: ${gradingContext}. Target English: ${word}. Target Japanese meaning: ${meaningJa}. Learner answer: ${userAnswer}. ${rule} Be fair but not over-generous. For en-ja, a valid dictionary meaning must be marked correct even if it differs from the meaning suggested by the later example sentence. For ja-en, judge only the displayed Japanese meaning. Only blank mode is context-sensitive.

When the learner answer is incorrect, also explain what the learner's answer itself normally means:
- en-ja: the learner answered in Japanese. actual_meaning should state in English what that Japanese answer means.
- ja-en: the learner answered in English. actual_meaning should state in Japanese what that English word/phrase means.
- blank: actual_meaning should state in Japanese what the learner's English answer means.
If correct, actual_meaning must be an empty string.

Return ONLY JSON {"correct":true,"score":100,"feedback_ja":"short Japanese feedback","accepted_answer":"best standard answer","actual_meaning":"meaning of the learner answer in the opposite language, or empty string if correct"}. score integer 0-100; >=80 means correct, <80 incorrect; no markdown.`;
  const d=await generateJson(p);const score=Math.max(0,Math.min(100,Math.round(Number(d.score)||0)));res.json({
    correct:score>=80,
    score,
    feedback_ja:String(d.feedback_ja||""),
    accepted_answer:String(d.accepted_answer||(mode==="en-ja"?meaningJa:word)),
    actual_meaning:score>=80 ? "" : String(d.actual_meaning||"")
  });
}catch(e){console.error(e);res.status(500).json({error:e.message||"回答判定に失敗しました。"});}});


const WRITING_GRAMMAR_POOLS = {
  "A1": [
    {
      "id": "a1-g001",
      "name_ja": "be動詞：肯定文",
      "pattern": "be + 名詞/形容詞/場所",
      "function_ja": "人・物の状態や属性を表す基本文",
      "prompt_rule": "人・物の状態や属性を表す基本文ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「be + 名詞/形容詞/場所」を明確に使わせる。"
    },
    {
      "id": "a1-g002",
      "name_ja": "be動詞：否定文",
      "pattern": "be + 名詞/形容詞/場所",
      "function_ja": "be not を使って状態を否定する",
      "prompt_rule": "be not を使って状態を否定することが自然に必要になる、短く実用的な文を作る。ターゲット構文「be + 名詞/形容詞/場所」を明確に使わせる。"
    },
    {
      "id": "a1-g003",
      "name_ja": "be動詞：Yes/No疑問文",
      "pattern": "be + 名詞/形容詞/場所",
      "function_ja": "be動詞を文頭に置いて質問する",
      "prompt_rule": "be動詞を文頭に置いて質問することが自然に必要になる、短く実用的な文を作る。ターゲット構文「be + 名詞/形容詞/場所」を明確に使わせる。"
    },
    {
      "id": "a1-g004",
      "name_ja": "be動詞：Wh疑問文",
      "pattern": "be + 名詞/形容詞/場所",
      "function_ja": "who/what/where + be で情報を尋ねる",
      "prompt_rule": "who/what/where + be で情報を尋ねることが自然に必要になる、短く実用的な文を作る。ターゲット構文「be + 名詞/形容詞/場所」を明確に使わせる。"
    },
    {
      "id": "a1-g005",
      "name_ja": "be動詞：場所表現",
      "pattern": "be + 名詞/形容詞/場所",
      "function_ja": "be + 前置詞句で所在を表す",
      "prompt_rule": "be + 前置詞句で所在を表すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「be + 名詞/形容詞/場所」を明確に使わせる。"
    },
    {
      "id": "a1-g006",
      "name_ja": "一般動詞の現在形：習慣",
      "pattern": "主語 + 動詞現在形",
      "function_ja": "日常的な習慣を表す",
      "prompt_rule": "日常的な習慣を表すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「主語 + 動詞現在形」を明確に使わせる。"
    },
    {
      "id": "a1-g007",
      "name_ja": "一般動詞の現在形：一般事実",
      "pattern": "主語 + 動詞現在形",
      "function_ja": "普遍的・一般的な事実を表す",
      "prompt_rule": "普遍的・一般的な事実を表すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「主語 + 動詞現在形」を明確に使わせる。"
    },
    {
      "id": "a1-g008",
      "name_ja": "一般動詞の現在形：三単現",
      "pattern": "主語 + 動詞現在形",
      "function_ja": "he/she/it で -s/-es を使う",
      "prompt_rule": "he/she/it で -s/-es を使うことが自然に必要になる、短く実用的な文を作る。ターゲット構文「主語 + 動詞現在形」を明確に使わせる。"
    },
    {
      "id": "a1-g009",
      "name_ja": "一般動詞の現在形：否定文",
      "pattern": "主語 + 動詞現在形",
      "function_ja": "do/does not + 動詞原形で否定する",
      "prompt_rule": "do/does not + 動詞原形で否定することが自然に必要になる、短く実用的な文を作る。ターゲット構文「主語 + 動詞現在形」を明確に使わせる。"
    },
    {
      "id": "a1-g010",
      "name_ja": "一般動詞の現在形：疑問文",
      "pattern": "主語 + 動詞現在形",
      "function_ja": "Do/Does + 主語 + 動詞原形で尋ねる",
      "prompt_rule": "Do/Does + 主語 + 動詞原形で尋ねることが自然に必要になる、短く実用的な文を作る。ターゲット構文「主語 + 動詞現在形」を明確に使わせる。"
    },
    {
      "id": "a1-g011",
      "name_ja": "現在進行形：今していること",
      "pattern": "be + V-ing",
      "function_ja": "発話時点で進行中の動作",
      "prompt_rule": "発話時点で進行中の動作ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「be + V-ing」を明確に使わせる。"
    },
    {
      "id": "a1-g012",
      "name_ja": "現在進行形：一時的な状態",
      "pattern": "be + V-ing",
      "function_ja": "一時的に続いている活動",
      "prompt_rule": "一時的に続いている活動ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「be + V-ing」を明確に使わせる。"
    },
    {
      "id": "a1-g013",
      "name_ja": "現在進行形：否定文",
      "pattern": "be + V-ing",
      "function_ja": "be not + V-ing",
      "prompt_rule": "be not + V-ingことが自然に必要になる、短く実用的な文を作る。ターゲット構文「be + V-ing」を明確に使わせる。"
    },
    {
      "id": "a1-g014",
      "name_ja": "現在進行形：疑問文",
      "pattern": "be + V-ing",
      "function_ja": "be + 主語 + V-ing",
      "prompt_rule": "be + 主語 + V-ingことが自然に必要になる、短く実用的な文を作る。ターゲット構文「be + V-ing」を明確に使わせる。"
    },
    {
      "id": "a1-g015",
      "name_ja": "現在進行形：近い予定",
      "pattern": "be + V-ing",
      "function_ja": "予定済みの近い未来を表す",
      "prompt_rule": "予定済みの近い未来を表すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「be + V-ing」を明確に使わせる。"
    },
    {
      "id": "a1-g016",
      "name_ja": "過去形：過去の出来事",
      "pattern": "動詞の過去形",
      "function_ja": "過去の一回の出来事",
      "prompt_rule": "過去の一回の出来事ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「動詞の過去形」を明確に使わせる。"
    },
    {
      "id": "a1-g017",
      "name_ja": "過去形：過去の状態",
      "pattern": "動詞の過去形",
      "function_ja": "was/were を使った状態",
      "prompt_rule": "was/were を使った状態ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「動詞の過去形」を明確に使わせる。"
    },
    {
      "id": "a1-g018",
      "name_ja": "過去形：規則変化",
      "pattern": "動詞の過去形",
      "function_ja": "-ed の過去形",
      "prompt_rule": "-ed の過去形ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「動詞の過去形」を明確に使わせる。"
    },
    {
      "id": "a1-g019",
      "name_ja": "過去形：不規則変化",
      "pattern": "動詞の過去形",
      "function_ja": "go-went などの不規則過去形",
      "prompt_rule": "go-went などの不規則過去形ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「動詞の過去形」を明確に使わせる。"
    },
    {
      "id": "a1-g020",
      "name_ja": "過去形：過去の否定・疑問",
      "pattern": "動詞の過去形",
      "function_ja": "did/didn't + 動詞原形",
      "prompt_rule": "did/didn't + 動詞原形ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「動詞の過去形」を明確に使わせる。"
    },
    {
      "id": "a1-g021",
      "name_ja": "未来表現：その場の決定",
      "pattern": "will / be going to",
      "function_ja": "will でその場の意思決定",
      "prompt_rule": "will でその場の意思決定ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「will / be going to」を明確に使わせる。"
    },
    {
      "id": "a1-g022",
      "name_ja": "未来表現：予測",
      "pattern": "will / be going to",
      "function_ja": "will で未来を予測",
      "prompt_rule": "will で未来を予測ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「will / be going to」を明確に使わせる。"
    },
    {
      "id": "a1-g023",
      "name_ja": "未来表現：予定",
      "pattern": "will / be going to",
      "function_ja": "be going to で予定を表す",
      "prompt_rule": "be going to で予定を表すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「will / be going to」を明確に使わせる。"
    },
    {
      "id": "a1-g024",
      "name_ja": "未来表現：意図",
      "pattern": "will / be going to",
      "function_ja": "be going to で意図を表す",
      "prompt_rule": "be going to で意図を表すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「will / be going to」を明確に使わせる。"
    },
    {
      "id": "a1-g025",
      "name_ja": "未来表現：未来の否定・疑問",
      "pattern": "will / be going to",
      "function_ja": "will not / Will ...?",
      "prompt_rule": "will not / Will ...?ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「will / be going to」を明確に使わせる。"
    },
    {
      "id": "a1-g026",
      "name_ja": "can：能力",
      "pattern": "can + 動詞原形",
      "function_ja": "できる能力を表す",
      "prompt_rule": "できる能力を表すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「can + 動詞原形」を明確に使わせる。"
    },
    {
      "id": "a1-g027",
      "name_ja": "can：可能性",
      "pattern": "can + 動詞原形",
      "function_ja": "状況的に可能であることを表す",
      "prompt_rule": "状況的に可能であることを表すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「can + 動詞原形」を明確に使わせる。"
    },
    {
      "id": "a1-g028",
      "name_ja": "can：許可",
      "pattern": "can + 動詞原形",
      "function_ja": "Can I ...? で許可を求める",
      "prompt_rule": "Can I ...? で許可を求めることが自然に必要になる、短く実用的な文を作る。ターゲット構文「can + 動詞原形」を明確に使わせる。"
    },
    {
      "id": "a1-g029",
      "name_ja": "can：依頼",
      "pattern": "can + 動詞原形",
      "function_ja": "Can you ...? で依頼する",
      "prompt_rule": "Can you ...? で依頼することが自然に必要になる、短く実用的な文を作る。ターゲット構文「can + 動詞原形」を明確に使わせる。"
    },
    {
      "id": "a1-g030",
      "name_ja": "can：否定",
      "pattern": "can + 動詞原形",
      "function_ja": "cannot/can't で不可能を表す",
      "prompt_rule": "cannot/can't で不可能を表すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「can + 動詞原形」を明確に使わせる。"
    },
    {
      "id": "a1-g031",
      "name_ja": "there構文：単数の存在",
      "pattern": "there is / there are",
      "function_ja": "there is で一つの存在を示す",
      "prompt_rule": "there is で一つの存在を示すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「there is / there are」を明確に使わせる。"
    },
    {
      "id": "a1-g032",
      "name_ja": "there構文：複数の存在",
      "pattern": "there is / there are",
      "function_ja": "there are で複数の存在を示す",
      "prompt_rule": "there are で複数の存在を示すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「there is / there are」を明確に使わせる。"
    },
    {
      "id": "a1-g033",
      "name_ja": "there構文：否定",
      "pattern": "there is / there are",
      "function_ja": "there isn't/aren't",
      "prompt_rule": "there isn't/aren'tことが自然に必要になる、短く実用的な文を作る。ターゲット構文「there is / there are」を明確に使わせる。"
    },
    {
      "id": "a1-g034",
      "name_ja": "there構文：疑問",
      "pattern": "there is / there are",
      "function_ja": "Is/Are there ...?",
      "prompt_rule": "Is/Are there ...?ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「there is / there are」を明確に使わせる。"
    },
    {
      "id": "a1-g035",
      "name_ja": "there構文：数量表現",
      "pattern": "there is / there are",
      "function_ja": "some/any と組み合わせる",
      "prompt_rule": "some/any と組み合わせることが自然に必要になる、短く実用的な文を作る。ターゲット構文「there is / there are」を明確に使わせる。"
    },
    {
      "id": "a1-g036",
      "name_ja": "名詞と限定詞：不定冠詞",
      "pattern": "a/an/the・some/any・複数形",
      "function_ja": "初出の単数可算名詞に a/an",
      "prompt_rule": "初出の単数可算名詞に a/anことが自然に必要になる、短く実用的な文を作る。ターゲット構文「a/an/the・some/any・複数形」を明確に使わせる。"
    },
    {
      "id": "a1-g037",
      "name_ja": "名詞と限定詞：定冠詞",
      "pattern": "a/an/the・some/any・複数形",
      "function_ja": "特定されたものに the",
      "prompt_rule": "特定されたものに theことが自然に必要になる、短く実用的な文を作る。ターゲット構文「a/an/the・some/any・複数形」を明確に使わせる。"
    },
    {
      "id": "a1-g038",
      "name_ja": "名詞と限定詞：複数形",
      "pattern": "a/an/the・some/any・複数形",
      "function_ja": "複数の可算名詞を表す",
      "prompt_rule": "複数の可算名詞を表すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「a/an/the・some/any・複数形」を明確に使わせる。"
    },
    {
      "id": "a1-g039",
      "name_ja": "名詞と限定詞：some/any",
      "pattern": "a/an/the・some/any・複数形",
      "function_ja": "肯定・疑問・否定で数量を表す",
      "prompt_rule": "肯定・疑問・否定で数量を表すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「a/an/the・some/any・複数形」を明確に使わせる。"
    },
    {
      "id": "a1-g040",
      "name_ja": "名詞と限定詞：所有格",
      "pattern": "a/an/the・some/any・複数形",
      "function_ja": "my/your/his/her/our/their",
      "prompt_rule": "my/your/his/her/our/theirことが自然に必要になる、短く実用的な文を作る。ターゲット構文「a/an/the・some/any・複数形」を明確に使わせる。"
    },
    {
      "id": "a1-g041",
      "name_ja": "形容詞・副詞：名詞修飾",
      "pattern": "形容詞 / 基本副詞",
      "function_ja": "形容詞を名詞の前に置く",
      "prompt_rule": "形容詞を名詞の前に置くことが自然に必要になる、短く実用的な文を作る。ターゲット構文「形容詞 / 基本副詞」を明確に使わせる。"
    },
    {
      "id": "a1-g042",
      "name_ja": "形容詞・副詞：補語",
      "pattern": "形容詞 / 基本副詞",
      "function_ja": "be + 形容詞で状態を表す",
      "prompt_rule": "be + 形容詞で状態を表すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「形容詞 / 基本副詞」を明確に使わせる。"
    },
    {
      "id": "a1-g043",
      "name_ja": "形容詞・副詞：頻度副詞",
      "pattern": "形容詞 / 基本副詞",
      "function_ja": "always/often/sometimes/never",
      "prompt_rule": "always/often/sometimes/neverことが自然に必要になる、短く実用的な文を作る。ターゲット構文「形容詞 / 基本副詞」を明確に使わせる。"
    },
    {
      "id": "a1-g044",
      "name_ja": "形容詞・副詞：程度副詞",
      "pattern": "形容詞 / 基本副詞",
      "function_ja": "very/really で程度を表す",
      "prompt_rule": "very/really で程度を表すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「形容詞 / 基本副詞」を明確に使わせる。"
    },
    {
      "id": "a1-g045",
      "name_ja": "形容詞・副詞：様態副詞",
      "pattern": "形容詞 / 基本副詞",
      "function_ja": "slowly/carefully などで動作を修飾",
      "prompt_rule": "slowly/carefully などで動作を修飾ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「形容詞 / 基本副詞」を明確に使わせる。"
    },
    {
      "id": "a1-g046",
      "name_ja": "前置詞・接続：時の前置詞",
      "pattern": "at/in/on・and/but/because",
      "function_ja": "at/in/on で時を表す",
      "prompt_rule": "at/in/on で時を表すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「at/in/on・and/but/because」を明確に使わせる。"
    },
    {
      "id": "a1-g047",
      "name_ja": "前置詞・接続：場所の前置詞",
      "pattern": "at/in/on・and/but/because",
      "function_ja": "in/on/at/under/next to",
      "prompt_rule": "in/on/at/under/next toことが自然に必要になる、短く実用的な文を作る。ターゲット構文「at/in/on・and/but/because」を明確に使わせる。"
    },
    {
      "id": "a1-g048",
      "name_ja": "前置詞・接続：and",
      "pattern": "at/in/on・and/but/because",
      "function_ja": "情報を追加する",
      "prompt_rule": "情報を追加することが自然に必要になる、短く実用的な文を作る。ターゲット構文「at/in/on・and/but/because」を明確に使わせる。"
    },
    {
      "id": "a1-g049",
      "name_ja": "前置詞・接続：but",
      "pattern": "at/in/on・and/but/because",
      "function_ja": "対比を表す",
      "prompt_rule": "対比を表すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「at/in/on・and/but/because」を明確に使わせる。"
    },
    {
      "id": "a1-g050",
      "name_ja": "前置詞・接続：because",
      "pattern": "at/in/on・and/but/because",
      "function_ja": "理由を表す",
      "prompt_rule": "理由を表すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「at/in/on・and/but/because」を明確に使わせる。"
    }
  ],
  "A2": [
    {
      "id": "a2-g001",
      "name_ja": "現在完了：経験",
      "pattern": "have/has + 過去分詞",
      "function_ja": "have ever/never + 過去分詞",
      "prompt_rule": "have ever/never + 過去分詞ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「have/has + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "a2-g002",
      "name_ja": "現在完了：完了",
      "pattern": "have/has + 過去分詞",
      "function_ja": "just/already/yet と使う",
      "prompt_rule": "just/already/yet と使うことが自然に必要になる、短く実用的な文を作る。ターゲット構文「have/has + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "a2-g003",
      "name_ja": "現在完了：継続",
      "pattern": "have/has + 過去分詞",
      "function_ja": "for/since と使う",
      "prompt_rule": "for/since と使うことが自然に必要になる、短く実用的な文を作る。ターゲット構文「have/has + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "a2-g004",
      "name_ja": "現在完了：結果",
      "pattern": "have/has + 過去分詞",
      "function_ja": "過去の出来事の現在への結果",
      "prompt_rule": "過去の出来事の現在への結果ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「have/has + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "a2-g005",
      "name_ja": "現在完了：疑問",
      "pattern": "have/has + 過去分詞",
      "function_ja": "Have you ever ...?",
      "prompt_rule": "Have you ever ...?ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「have/has + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "a2-g006",
      "name_ja": "現在完了：否定",
      "pattern": "have/has + 過去分詞",
      "function_ja": "haven't/hasn't + 過去分詞",
      "prompt_rule": "haven't/hasn't + 過去分詞ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「have/has + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "a2-g007",
      "name_ja": "現在完了：been/gone",
      "pattern": "have/has + 過去分詞",
      "function_ja": "have been to と have gone to の区別",
      "prompt_rule": "have been to と have gone to の区別ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「have/has + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "a2-g008",
      "name_ja": "比較：比較級",
      "pattern": "比較級・最上級・同等比較",
      "function_ja": "-er/more ... than",
      "prompt_rule": "-er/more ... thanことが自然に必要になる、短く実用的な文を作る。ターゲット構文「比較級・最上級・同等比較」を明確に使わせる。"
    },
    {
      "id": "a2-g009",
      "name_ja": "比較：最上級",
      "pattern": "比較級・最上級・同等比較",
      "function_ja": "the -est/most ...",
      "prompt_rule": "the -est/most ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「比較級・最上級・同等比較」を明確に使わせる。"
    },
    {
      "id": "a2-g010",
      "name_ja": "比較：同等比較",
      "pattern": "比較級・最上級・同等比較",
      "function_ja": "as ... as",
      "prompt_rule": "as ... asことが自然に必要になる、短く実用的な文を作る。ターゲット構文「比較級・最上級・同等比較」を明確に使わせる。"
    },
    {
      "id": "a2-g011",
      "name_ja": "比較：比較級の否定",
      "pattern": "比較級・最上級・同等比較",
      "function_ja": "not as ... as",
      "prompt_rule": "not as ... asことが自然に必要になる、短く実用的な文を作る。ターゲット構文「比較級・最上級・同等比較」を明確に使わせる。"
    },
    {
      "id": "a2-g012",
      "name_ja": "比較：much/a little + 比較級",
      "pattern": "比較級・最上級・同等比較",
      "function_ja": "比較の程度",
      "prompt_rule": "比較の程度ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「比較級・最上級・同等比較」を明確に使わせる。"
    },
    {
      "id": "a2-g013",
      "name_ja": "比較：one of the + 最上級",
      "pattern": "比較級・最上級・同等比較",
      "function_ja": "最上級の集合表現",
      "prompt_rule": "最上級の集合表現ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「比較級・最上級・同等比較」を明確に使わせる。"
    },
    {
      "id": "a2-g014",
      "name_ja": "比較：比較対象省略",
      "pattern": "比較級・最上級・同等比較",
      "function_ja": "than I expected など自然な比較",
      "prompt_rule": "than I expected など自然な比較ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「比較級・最上級・同等比較」を明確に使わせる。"
    },
    {
      "id": "a2-g015",
      "name_ja": "不定詞：目的",
      "pattern": "to + 動詞原形",
      "function_ja": "〜するために",
      "prompt_rule": "〜するためにことが自然に必要になる、短く実用的な文を作る。ターゲット構文「to + 動詞原形」を明確に使わせる。"
    },
    {
      "id": "a2-g016",
      "name_ja": "不定詞：名詞用法",
      "pattern": "to + 動詞原形",
      "function_ja": "〜すること",
      "prompt_rule": "〜することことが自然に必要になる、短く実用的な文を作る。ターゲット構文「to + 動詞原形」を明確に使わせる。"
    },
    {
      "id": "a2-g017",
      "name_ja": "不定詞：形容詞用法",
      "pattern": "to + 動詞原形",
      "function_ja": "〜するための/〜すべき",
      "prompt_rule": "〜するための/〜すべきことが自然に必要になる、短く実用的な文を作る。ターゲット構文「to + 動詞原形」を明確に使わせる。"
    },
    {
      "id": "a2-g018",
      "name_ja": "不定詞：want to",
      "pattern": "to + 動詞原形",
      "function_ja": "希望",
      "prompt_rule": "希望ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「to + 動詞原形」を明確に使わせる。"
    },
    {
      "id": "a2-g019",
      "name_ja": "不定詞：need to",
      "pattern": "to + 動詞原形",
      "function_ja": "必要",
      "prompt_rule": "必要ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「to + 動詞原形」を明確に使わせる。"
    },
    {
      "id": "a2-g020",
      "name_ja": "不定詞：too ... to",
      "pattern": "to + 動詞原形",
      "function_ja": "〜すぎてできない",
      "prompt_rule": "〜すぎてできないことが自然に必要になる、短く実用的な文を作る。ターゲット構文「to + 動詞原形」を明確に使わせる。"
    },
    {
      "id": "a2-g021",
      "name_ja": "不定詞：... enough to",
      "pattern": "to + 動詞原形",
      "function_ja": "〜するのに十分",
      "prompt_rule": "〜するのに十分ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「to + 動詞原形」を明確に使わせる。"
    },
    {
      "id": "a2-g022",
      "name_ja": "動名詞：主語",
      "pattern": "V-ing",
      "function_ja": "〜することは…",
      "prompt_rule": "〜することは…ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「V-ing」を明確に使わせる。"
    },
    {
      "id": "a2-g023",
      "name_ja": "動名詞：目的語",
      "pattern": "V-ing",
      "function_ja": "enjoy/finish/avoid + V-ing",
      "prompt_rule": "enjoy/finish/avoid + V-ingことが自然に必要になる、短く実用的な文を作る。ターゲット構文「V-ing」を明確に使わせる。"
    },
    {
      "id": "a2-g024",
      "name_ja": "動名詞：前置詞後",
      "pattern": "V-ing",
      "function_ja": "after/before/by + V-ing",
      "prompt_rule": "after/before/by + V-ingことが自然に必要になる、短く実用的な文を作る。ターゲット構文「V-ing」を明確に使わせる。"
    },
    {
      "id": "a2-g025",
      "name_ja": "動名詞：go + V-ing",
      "pattern": "V-ing",
      "function_ja": "活動を表す",
      "prompt_rule": "活動を表すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「V-ing」を明確に使わせる。"
    },
    {
      "id": "a2-g026",
      "name_ja": "動名詞：like + V-ing",
      "pattern": "V-ing",
      "function_ja": "好み",
      "prompt_rule": "好みことが自然に必要になる、短く実用的な文を作る。ターゲット構文「V-ing」を明確に使わせる。"
    },
    {
      "id": "a2-g027",
      "name_ja": "動名詞：stop + V-ing",
      "pattern": "V-ing",
      "function_ja": "行為をやめる",
      "prompt_rule": "行為をやめることが自然に必要になる、短く実用的な文を作る。ターゲット構文「V-ing」を明確に使わせる。"
    },
    {
      "id": "a2-g028",
      "name_ja": "動名詞：動名詞と不定詞の基本区別",
      "pattern": "V-ing",
      "function_ja": "目的語としての使い分け",
      "prompt_rule": "目的語としての使い分けことが自然に必要になる、短く実用的な文を作る。ターゲット構文「V-ing」を明確に使わせる。"
    },
    {
      "id": "a2-g029",
      "name_ja": "助動詞：should 助言",
      "pattern": "should/must/have to/may/might",
      "function_ja": "〜した方がよい",
      "prompt_rule": "〜した方がよいことが自然に必要になる、短く実用的な文を作る。ターゲット構文「should/must/have to/may/might」を明確に使わせる。"
    },
    {
      "id": "a2-g030",
      "name_ja": "助動詞：must 義務",
      "pattern": "should/must/have to/may/might",
      "function_ja": "強い義務",
      "prompt_rule": "強い義務ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「should/must/have to/may/might」を明確に使わせる。"
    },
    {
      "id": "a2-g031",
      "name_ja": "助動詞：have to 必要",
      "pattern": "should/must/have to/may/might",
      "function_ja": "外的必要",
      "prompt_rule": "外的必要ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「should/must/have to/may/might」を明確に使わせる。"
    },
    {
      "id": "a2-g032",
      "name_ja": "助動詞：mustn't 禁止",
      "pattern": "should/must/have to/may/might",
      "function_ja": "〜してはいけない",
      "prompt_rule": "〜してはいけないことが自然に必要になる、短く実用的な文を作る。ターゲット構文「should/must/have to/may/might」を明確に使わせる。"
    },
    {
      "id": "a2-g033",
      "name_ja": "助動詞：don't have to 不要",
      "pattern": "should/must/have to/may/might",
      "function_ja": "〜する必要はない",
      "prompt_rule": "〜する必要はないことが自然に必要になる、短く実用的な文を作る。ターゲット構文「should/must/have to/may/might」を明確に使わせる。"
    },
    {
      "id": "a2-g034",
      "name_ja": "助動詞：may 許可・可能性",
      "pattern": "should/must/have to/may/might",
      "function_ja": "〜してよい/かもしれない",
      "prompt_rule": "〜してよい/かもしれないことが自然に必要になる、短く実用的な文を作る。ターゲット構文「should/must/have to/may/might」を明確に使わせる。"
    },
    {
      "id": "a2-g035",
      "name_ja": "助動詞：might 弱い可能性",
      "pattern": "should/must/have to/may/might",
      "function_ja": "〜かもしれない",
      "prompt_rule": "〜かもしれないことが自然に必要になる、短く実用的な文を作る。ターゲット構文「should/must/have to/may/might」を明確に使わせる。"
    },
    {
      "id": "a2-g036",
      "name_ja": "受動態：現在受動",
      "pattern": "be + 過去分詞",
      "function_ja": "is/are + 過去分詞",
      "prompt_rule": "is/are + 過去分詞ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「be + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "a2-g037",
      "name_ja": "受動態：過去受動",
      "pattern": "be + 過去分詞",
      "function_ja": "was/were + 過去分詞",
      "prompt_rule": "was/were + 過去分詞ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「be + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "a2-g038",
      "name_ja": "受動態：by行為者",
      "pattern": "be + 過去分詞",
      "function_ja": "by + 行為者",
      "prompt_rule": "by + 行為者ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「be + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "a2-g039",
      "name_ja": "受動態：行為者省略",
      "pattern": "be + 過去分詞",
      "function_ja": "行為者が重要でない受動態",
      "prompt_rule": "行為者が重要でない受動態ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「be + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "a2-g040",
      "name_ja": "受動態：助動詞受動",
      "pattern": "be + 過去分詞",
      "function_ja": "can/must + be + 過去分詞",
      "prompt_rule": "can/must + be + 過去分詞ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「be + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "a2-g041",
      "name_ja": "受動態：疑問受動",
      "pattern": "be + 過去分詞",
      "function_ja": "Is it made ...?",
      "prompt_rule": "Is it made ...?ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「be + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "a2-g042",
      "name_ja": "受動態：否定受動",
      "pattern": "be + 過去分詞",
      "function_ja": "isn't/wasn't + 過去分詞",
      "prompt_rule": "isn't/wasn't + 過去分詞ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「be + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "a2-g043",
      "name_ja": "従属接続詞：because 理由",
      "pattern": "because/if/when/before/after/while/although",
      "function_ja": "理由節",
      "prompt_rule": "理由節ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「because/if/when/before/after/while/although」を明確に使わせる。"
    },
    {
      "id": "a2-g044",
      "name_ja": "従属接続詞：if 条件",
      "pattern": "because/if/when/before/after/while/although",
      "function_ja": "現実的な条件",
      "prompt_rule": "現実的な条件ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「because/if/when/before/after/while/although」を明確に使わせる。"
    },
    {
      "id": "a2-g045",
      "name_ja": "従属接続詞：when 時",
      "pattern": "because/if/when/before/after/while/although",
      "function_ja": "〜するとき",
      "prompt_rule": "〜するときことが自然に必要になる、短く実用的な文を作る。ターゲット構文「because/if/when/before/after/while/although」を明確に使わせる。"
    },
    {
      "id": "a2-g046",
      "name_ja": "従属接続詞：before",
      "pattern": "because/if/when/before/after/while/although",
      "function_ja": "〜する前に",
      "prompt_rule": "〜する前にことが自然に必要になる、短く実用的な文を作る。ターゲット構文「because/if/when/before/after/while/although」を明確に使わせる。"
    },
    {
      "id": "a2-g047",
      "name_ja": "従属接続詞：after",
      "pattern": "because/if/when/before/after/while/although",
      "function_ja": "〜した後で",
      "prompt_rule": "〜した後でことが自然に必要になる、短く実用的な文を作る。ターゲット構文「because/if/when/before/after/while/although」を明確に使わせる。"
    },
    {
      "id": "a2-g048",
      "name_ja": "従属接続詞：while",
      "pattern": "because/if/when/before/after/while/although",
      "function_ja": "〜している間",
      "prompt_rule": "〜している間ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「because/if/when/before/after/while/although」を明確に使わせる。"
    },
    {
      "id": "a2-g049",
      "name_ja": "従属接続詞：although",
      "pattern": "because/if/when/before/after/while/although",
      "function_ja": "〜だけれども",
      "prompt_rule": "〜だけれどもことが自然に必要になる、短く実用的な文を作る。ターゲット構文「because/if/when/before/after/while/although」を明確に使わせる。"
    },
    {
      "id": "a2-g050",
      "name_ja": "関係詞基礎：who 主格",
      "pattern": "who/which/that",
      "function_ja": "人を説明する",
      "prompt_rule": "人を説明することが自然に必要になる、短く実用的な文を作る。ターゲット構文「who/which/that」を明確に使わせる。"
    },
    {
      "id": "a2-g051",
      "name_ja": "関係詞基礎：which 主格",
      "pattern": "who/which/that",
      "function_ja": "物を説明する",
      "prompt_rule": "物を説明することが自然に必要になる、短く実用的な文を作る。ターゲット構文「who/which/that」を明確に使わせる。"
    },
    {
      "id": "a2-g052",
      "name_ja": "関係詞基礎：that 主格",
      "pattern": "who/which/that",
      "function_ja": "人・物を説明する",
      "prompt_rule": "人・物を説明することが自然に必要になる、短く実用的な文を作る。ターゲット構文「who/which/that」を明確に使わせる。"
    },
    {
      "id": "a2-g053",
      "name_ja": "関係詞基礎：目的格 who/which/that",
      "pattern": "who/which/that",
      "function_ja": "目的語を補う",
      "prompt_rule": "目的語を補うことが自然に必要になる、短く実用的な文を作る。ターゲット構文「who/which/that」を明確に使わせる。"
    },
    {
      "id": "a2-g054",
      "name_ja": "関係詞基礎：目的格省略",
      "pattern": "who/which/that",
      "function_ja": "省略可能な関係代名詞",
      "prompt_rule": "省略可能な関係代名詞ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「who/which/that」を明確に使わせる。"
    },
    {
      "id": "a2-g055",
      "name_ja": "関係詞基礎：where 基礎",
      "pattern": "who/which/that",
      "function_ja": "場所を説明する",
      "prompt_rule": "場所を説明することが自然に必要になる、短く実用的な文を作る。ターゲット構文「who/which/that」を明確に使わせる。"
    },
    {
      "id": "a2-g056",
      "name_ja": "関係詞基礎：関係詞の先行詞",
      "pattern": "who/which/that",
      "function_ja": "どの名詞を説明するか",
      "prompt_rule": "どの名詞を説明するかことが自然に必要になる、短く実用的な文を作る。ターゲット構文「who/which/that」を明確に使わせる。"
    },
    {
      "id": "a2-g057",
      "name_ja": "数量・代名詞：many/much",
      "pattern": "much/many/few/little/some/any/each",
      "function_ja": "可算・不可算の区別",
      "prompt_rule": "可算・不可算の区別ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「much/many/few/little/some/any/each」を明確に使わせる。"
    },
    {
      "id": "a2-g058",
      "name_ja": "数量・代名詞：a few/few",
      "pattern": "much/many/few/little/some/any/each",
      "function_ja": "少しある/ほとんどない",
      "prompt_rule": "少しある/ほとんどないことが自然に必要になる、短く実用的な文を作る。ターゲット構文「much/many/few/little/some/any/each」を明確に使わせる。"
    },
    {
      "id": "a2-g059",
      "name_ja": "数量・代名詞：a little/little",
      "pattern": "much/many/few/little/some/any/each",
      "function_ja": "少しある/ほとんどない",
      "prompt_rule": "少しある/ほとんどないことが自然に必要になる、短く実用的な文を作る。ターゲット構文「much/many/few/little/some/any/each」を明確に使わせる。"
    },
    {
      "id": "a2-g060",
      "name_ja": "数量・代名詞：some/any 応用",
      "pattern": "much/many/few/little/some/any/each",
      "function_ja": "依頼・勧誘で some",
      "prompt_rule": "依頼・勧誘で someことが自然に必要になる、短く実用的な文を作る。ターゲット構文「much/many/few/little/some/any/each」を明確に使わせる。"
    },
    {
      "id": "a2-g061",
      "name_ja": "数量・代名詞：each/every",
      "pattern": "much/many/few/little/some/any/each",
      "function_ja": "個別性と全体性",
      "prompt_rule": "個別性と全体性ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「much/many/few/little/some/any/each」を明確に使わせる。"
    },
    {
      "id": "a2-g062",
      "name_ja": "数量・代名詞：another/other",
      "pattern": "much/many/few/little/some/any/each",
      "function_ja": "別のもの・他のもの",
      "prompt_rule": "別のもの・他のものことが自然に必要になる、短く実用的な文を作る。ターゲット構文「much/many/few/little/some/any/each」を明確に使わせる。"
    },
    {
      "id": "a2-g063",
      "name_ja": "数量・代名詞：one/ones",
      "pattern": "much/many/few/little/some/any/each",
      "function_ja": "名詞の代用",
      "prompt_rule": "名詞の代用ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「much/many/few/little/some/any/each」を明確に使わせる。"
    },
    {
      "id": "a2-g064",
      "name_ja": "文型・補語：SVC",
      "pattern": "SVO/SVC/SVOO/SVOC",
      "function_ja": "be/become/look + 補語",
      "prompt_rule": "be/become/look + 補語ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「SVO/SVC/SVOO/SVOC」を明確に使わせる。"
    },
    {
      "id": "a2-g065",
      "name_ja": "文型・補語：SVO",
      "pattern": "SVO/SVC/SVOO/SVOC",
      "function_ja": "他動詞 + 目的語",
      "prompt_rule": "他動詞 + 目的語ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「SVO/SVC/SVOO/SVOC」を明確に使わせる。"
    },
    {
      "id": "a2-g066",
      "name_ja": "文型・補語：SVOO",
      "pattern": "SVO/SVC/SVOO/SVOC",
      "function_ja": "give/show/tell + 人 + 物",
      "prompt_rule": "give/show/tell + 人 + 物ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「SVO/SVC/SVOO/SVOC」を明確に使わせる。"
    },
    {
      "id": "a2-g067",
      "name_ja": "文型・補語：SVOOの書換え",
      "pattern": "SVO/SVC/SVOO/SVOC",
      "function_ja": "give A B → give B to A",
      "prompt_rule": "give A B → give B to Aことが自然に必要になる、短く実用的な文を作る。ターゲット構文「SVO/SVC/SVOO/SVOC」を明確に使わせる。"
    },
    {
      "id": "a2-g068",
      "name_ja": "文型・補語：SVOC make",
      "pattern": "SVO/SVC/SVOO/SVOC",
      "function_ja": "make + O + 形容詞",
      "prompt_rule": "make + O + 形容詞ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「SVO/SVC/SVOO/SVOC」を明確に使わせる。"
    },
    {
      "id": "a2-g069",
      "name_ja": "文型・補語：SVOC call",
      "pattern": "SVO/SVC/SVOO/SVOC",
      "function_ja": "call + O + 名詞",
      "prompt_rule": "call + O + 名詞ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「SVO/SVC/SVOO/SVOC」を明確に使わせる。"
    },
    {
      "id": "a2-g070",
      "name_ja": "文型・補語：知覚の基礎",
      "pattern": "SVO/SVC/SVOO/SVOC",
      "function_ja": "see/hear + O + 動詞原形",
      "prompt_rule": "see/hear + O + 動詞原形ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「SVO/SVC/SVOO/SVOC」を明確に使わせる。"
    }
  ],
  "B1": [
    {
      "id": "b1-g001",
      "name_ja": "過去完了：過去より前",
      "pattern": "had + 過去分詞",
      "function_ja": "過去の基準時より以前",
      "prompt_rule": "過去の基準時より以前ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「had + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "b1-g002",
      "name_ja": "過去完了：完了",
      "pattern": "had + 過去分詞",
      "function_ja": "その時までに完了",
      "prompt_rule": "その時までに完了ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「had + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "b1-g003",
      "name_ja": "過去完了：経験",
      "pattern": "had + 過去分詞",
      "function_ja": "その時までの経験",
      "prompt_rule": "その時までの経験ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「had + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "b1-g004",
      "name_ja": "過去完了：継続",
      "pattern": "had + 過去分詞",
      "function_ja": "その時まで続いていた状態",
      "prompt_rule": "その時まで続いていた状態ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「had + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "b1-g005",
      "name_ja": "過去完了：before節",
      "pattern": "had + 過去分詞",
      "function_ja": "before + 過去形との関係",
      "prompt_rule": "before + 過去形との関係ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「had + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "b1-g006",
      "name_ja": "過去完了：after節",
      "pattern": "had + 過去分詞",
      "function_ja": "after + 過去完了",
      "prompt_rule": "after + 過去完了ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「had + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "b1-g007",
      "name_ja": "過去完了：when節",
      "pattern": "had + 過去分詞",
      "function_ja": "出来事の前後関係を明確化",
      "prompt_rule": "出来事の前後関係を明確化ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「had + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "b1-g008",
      "name_ja": "過去完了：already",
      "pattern": "had + 過去分詞",
      "function_ja": "had already + 過去分詞",
      "prompt_rule": "had already + 過去分詞ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「had + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "b1-g009",
      "name_ja": "過去完了：never",
      "pattern": "had + 過去分詞",
      "function_ja": "had never + 過去分詞",
      "prompt_rule": "had never + 過去分詞ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「had + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "b1-g010",
      "name_ja": "過去完了：理由背景",
      "pattern": "had + 過去分詞",
      "function_ja": "過去の結果の背景を示す",
      "prompt_rule": "過去の結果の背景を示すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「had + 過去分詞」を明確に使わせる。"
    },
    {
      "id": "b1-g011",
      "name_ja": "現在完了進行形：継続動作",
      "pattern": "have/has been + V-ing",
      "function_ja": "過去から今まで続く動作",
      "prompt_rule": "過去から今まで続く動作ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「have/has been + V-ing」を明確に使わせる。"
    },
    {
      "id": "b1-g012",
      "name_ja": "現在完了進行形：最近の活動",
      "pattern": "have/has been + V-ing",
      "function_ja": "最近続けている活動",
      "prompt_rule": "最近続けている活動ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「have/has been + V-ing」を明確に使わせる。"
    },
    {
      "id": "b1-g013",
      "name_ja": "現在完了進行形：for",
      "pattern": "have/has been + V-ing",
      "function_ja": "期間を示す",
      "prompt_rule": "期間を示すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「have/has been + V-ing」を明確に使わせる。"
    },
    {
      "id": "b1-g014",
      "name_ja": "現在完了進行形：since",
      "pattern": "have/has been + V-ing",
      "function_ja": "起点を示す",
      "prompt_rule": "起点を示すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「have/has been + V-ing」を明確に使わせる。"
    },
    {
      "id": "b1-g015",
      "name_ja": "現在完了進行形：疑問",
      "pattern": "have/has been + V-ing",
      "function_ja": "How long have you been ...?",
      "prompt_rule": "How long have you been ...?ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「have/has been + V-ing」を明確に使わせる。"
    },
    {
      "id": "b1-g016",
      "name_ja": "現在完了進行形：一時的継続",
      "pattern": "have/has been + V-ing",
      "function_ja": "一時的な継続活動",
      "prompt_rule": "一時的な継続活動ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「have/has been + V-ing」を明確に使わせる。"
    },
    {
      "id": "b1-g017",
      "name_ja": "現在完了進行形：現在結果",
      "pattern": "have/has been + V-ing",
      "function_ja": "活動の結果が今見える",
      "prompt_rule": "活動の結果が今見えることが自然に必要になる、短く実用的な文を作る。ターゲット構文「have/has been + V-ing」を明確に使わせる。"
    },
    {
      "id": "b1-g018",
      "name_ja": "現在完了進行形：否定",
      "pattern": "have/has been + V-ing",
      "function_ja": "haven't been + V-ing",
      "prompt_rule": "haven't been + V-ingことが自然に必要になる、短く実用的な文を作る。ターゲット構文「have/has been + V-ing」を明確に使わせる。"
    },
    {
      "id": "b1-g019",
      "name_ja": "現在完了進行形：現在完了との比較",
      "pattern": "have/has been + V-ing",
      "function_ja": "状態/回数との使い分け",
      "prompt_rule": "状態/回数との使い分けことが自然に必要になる、短く実用的な文を作る。ターゲット構文「have/has been + V-ing」を明確に使わせる。"
    },
    {
      "id": "b1-g020",
      "name_ja": "現在完了進行形：work/study型",
      "pattern": "have/has been + V-ing",
      "function_ja": "長期活動を自然に表す",
      "prompt_rule": "長期活動を自然に表すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「have/has been + V-ing」を明確に使わせる。"
    },
    {
      "id": "b1-g021",
      "name_ja": "未来進行・未来完了：未来進行",
      "pattern": "will be V-ing / will have p.p.",
      "function_ja": "未来のある時点で進行中",
      "prompt_rule": "未来のある時点で進行中ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「will be V-ing / will have p.p.」を明確に使わせる。"
    },
    {
      "id": "b1-g022",
      "name_ja": "未来進行・未来完了：予定の確認",
      "pattern": "will be V-ing / will have p.p.",
      "function_ja": "Will you be ...?",
      "prompt_rule": "Will you be ...?ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「will be V-ing / will have p.p.」を明確に使わせる。"
    },
    {
      "id": "b1-g023",
      "name_ja": "未来進行・未来完了：丁寧な予定質問",
      "pattern": "will be V-ing / will have p.p.",
      "function_ja": "相手の予定を控えめに尋ねる",
      "prompt_rule": "相手の予定を控えめに尋ねることが自然に必要になる、短く実用的な文を作る。ターゲット構文「will be V-ing / will have p.p.」を明確に使わせる。"
    },
    {
      "id": "b1-g024",
      "name_ja": "未来進行・未来完了：未来完了",
      "pattern": "will be V-ing / will have p.p.",
      "function_ja": "未来の期限までに完了",
      "prompt_rule": "未来の期限までに完了ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「will be V-ing / will have p.p.」を明確に使わせる。"
    },
    {
      "id": "b1-g025",
      "name_ja": "未来進行・未来完了：by + 時点",
      "pattern": "will be V-ing / will have p.p.",
      "function_ja": "期限を示す",
      "prompt_rule": "期限を示すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「will be V-ing / will have p.p.」を明確に使わせる。"
    },
    {
      "id": "b1-g026",
      "name_ja": "未来進行・未来完了：未来完了経験",
      "pattern": "will be V-ing / will have p.p.",
      "function_ja": "未来時点までの経験・回数",
      "prompt_rule": "未来時点までの経験・回数ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「will be V-ing / will have p.p.」を明確に使わせる。"
    },
    {
      "id": "b1-g027",
      "name_ja": "未来進行・未来完了：未来進行否定",
      "pattern": "will be V-ing / will have p.p.",
      "function_ja": "won't be V-ing",
      "prompt_rule": "won't be V-ingことが自然に必要になる、短く実用的な文を作る。ターゲット構文「will be V-ing / will have p.p.」を明確に使わせる。"
    },
    {
      "id": "b1-g028",
      "name_ja": "未来進行・未来完了：未来完了否定",
      "pattern": "will be V-ing / will have p.p.",
      "function_ja": "won't have p.p.",
      "prompt_rule": "won't have p.p.ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「will be V-ing / will have p.p.」を明確に使わせる。"
    },
    {
      "id": "b1-g029",
      "name_ja": "未来進行・未来完了：予測される進行",
      "pattern": "will be V-ing / will have p.p.",
      "function_ja": "自然な成り行きとしての未来",
      "prompt_rule": "自然な成り行きとしての未来ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「will be V-ing / will have p.p.」を明確に使わせる。"
    },
    {
      "id": "b1-g030",
      "name_ja": "未来進行・未来完了：期限表現",
      "pattern": "will be V-ing / will have p.p.",
      "function_ja": "by the time と未来完了",
      "prompt_rule": "by the time と未来完了ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「will be V-ing / will have p.p.」を明確に使わせる。"
    },
    {
      "id": "b1-g031",
      "name_ja": "仮定法基礎：現在の反実仮想",
      "pattern": "if + 過去形, would + 動詞原形",
      "function_ja": "今の事実と異なる仮定",
      "prompt_rule": "今の事実と異なる仮定ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「if + 過去形, would + 動詞原形」を明確に使わせる。"
    },
    {
      "id": "b1-g032",
      "name_ja": "仮定法基礎：助言 If I were you",
      "pattern": "if + 過去形, would + 動詞原形",
      "function_ja": "相手への助言",
      "prompt_rule": "相手への助言ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「if + 過去形, would + 動詞原形」を明確に使わせる。"
    },
    {
      "id": "b1-g033",
      "name_ja": "仮定法基礎：could",
      "pattern": "if + 過去形, would + 動詞原形",
      "function_ja": "能力・可能性の仮定",
      "prompt_rule": "能力・可能性の仮定ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「if + 過去形, would + 動詞原形」を明確に使わせる。"
    },
    {
      "id": "b1-g034",
      "name_ja": "仮定法基礎：might",
      "pattern": "if + 過去形, would + 動詞原形",
      "function_ja": "可能性の仮定",
      "prompt_rule": "可能性の仮定ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「if + 過去形, would + 動詞原形」を明確に使わせる。"
    },
    {
      "id": "b1-g035",
      "name_ja": "仮定法基礎：were",
      "pattern": "if + 過去形, would + 動詞原形",
      "function_ja": "I/he/she でも were",
      "prompt_rule": "I/he/she でも wereことが自然に必要になる、短く実用的な文を作る。ターゲット構文「if + 過去形, would + 動詞原形」を明確に使わせる。"
    },
    {
      "id": "b1-g036",
      "name_ja": "仮定法基礎：否定仮定",
      "pattern": "if + 過去形, would + 動詞原形",
      "function_ja": "if ... didn't ...",
      "prompt_rule": "if ... didn't ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「if + 過去形, would + 動詞原形」を明確に使わせる。"
    },
    {
      "id": "b1-g037",
      "name_ja": "仮定法基礎：願望 wish + 過去形",
      "pattern": "if + 過去形, would + 動詞原形",
      "function_ja": "現在の願望",
      "prompt_rule": "現在の願望ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「if + 過去形, would + 動詞原形」を明確に使わせる。"
    },
    {
      "id": "b1-g038",
      "name_ja": "仮定法基礎：would rather",
      "pattern": "if + 過去形, would + 動詞原形",
      "function_ja": "仮定的な好み",
      "prompt_rule": "仮定的な好みことが自然に必要になる、短く実用的な文を作る。ターゲット構文「if + 過去形, would + 動詞原形」を明確に使わせる。"
    },
    {
      "id": "b1-g039",
      "name_ja": "仮定法基礎：条件結果",
      "pattern": "if + 過去形, would + 動詞原形",
      "function_ja": "仮定と結果を対応させる",
      "prompt_rule": "仮定と結果を対応させることが自然に必要になる、短く実用的な文を作る。ターゲット構文「if + 過去形, would + 動詞原形」を明確に使わせる。"
    },
    {
      "id": "b1-g040",
      "name_ja": "仮定法基礎：現実条件との比較",
      "pattern": "if + 過去形, would + 動詞原形",
      "function_ja": "if現在形との違い",
      "prompt_rule": "if現在形との違いことが自然に必要になる、短く実用的な文を作る。ターゲット構文「if + 過去形, would + 動詞原形」を明確に使わせる。"
    },
    {
      "id": "b1-g041",
      "name_ja": "間接疑問：where",
      "pattern": "疑問詞 + S + V",
      "function_ja": "Do you know where ...?",
      "prompt_rule": "Do you know where ...?ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「疑問詞 + S + V」を明確に使わせる。"
    },
    {
      "id": "b1-g042",
      "name_ja": "間接疑問：when",
      "pattern": "疑問詞 + S + V",
      "function_ja": "Could you tell me when ...?",
      "prompt_rule": "Could you tell me when ...?ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「疑問詞 + S + V」を明確に使わせる。"
    },
    {
      "id": "b1-g043",
      "name_ja": "間接疑問：what",
      "pattern": "疑問詞 + S + V",
      "function_ja": "I wonder what ...",
      "prompt_rule": "I wonder what ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「疑問詞 + S + V」を明確に使わせる。"
    },
    {
      "id": "b1-g044",
      "name_ja": "間接疑問：who",
      "pattern": "疑問詞 + S + V",
      "function_ja": "Do you know who ...?",
      "prompt_rule": "Do you know who ...?ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「疑問詞 + S + V」を明確に使わせる。"
    },
    {
      "id": "b1-g045",
      "name_ja": "間接疑問：how",
      "pattern": "疑問詞 + S + V",
      "function_ja": "Can you tell me how ...?",
      "prompt_rule": "Can you tell me how ...?ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「疑問詞 + S + V」を明確に使わせる。"
    },
    {
      "id": "b1-g046",
      "name_ja": "間接疑問：whether/if",
      "pattern": "疑問詞 + S + V",
      "function_ja": "I don't know whether/if ...",
      "prompt_rule": "I don't know whether/if ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「疑問詞 + S + V」を明確に使わせる。"
    },
    {
      "id": "b1-g047",
      "name_ja": "間接疑問：語順",
      "pattern": "疑問詞 + S + V",
      "function_ja": "疑問文語順にしない",
      "prompt_rule": "疑問文語順にしないことが自然に必要になる、短く実用的な文を作る。ターゲット構文「疑問詞 + S + V」を明確に使わせる。"
    },
    {
      "id": "b1-g048",
      "name_ja": "間接疑問：丁寧依頼",
      "pattern": "疑問詞 + S + V",
      "function_ja": "Could you tell me ...",
      "prompt_rule": "Could you tell me ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「疑問詞 + S + V」を明確に使わせる。"
    },
    {
      "id": "b1-g049",
      "name_ja": "間接疑問：埋め込み疑問",
      "pattern": "疑問詞 + S + V",
      "function_ja": "主節の中に疑問内容を入れる",
      "prompt_rule": "主節の中に疑問内容を入れることが自然に必要になる、短く実用的な文を作る。ターゲット構文「疑問詞 + S + V」を明確に使わせる。"
    },
    {
      "id": "b1-g050",
      "name_ja": "間接疑問：do you think",
      "pattern": "疑問詞 + S + V",
      "function_ja": "Who do you think ...? 型",
      "prompt_rule": "Who do you think ...? 型ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「疑問詞 + S + V」を明確に使わせる。"
    },
    {
      "id": "b1-g051",
      "name_ja": "関係詞応用：whose",
      "pattern": "whose/where/when/非制限",
      "function_ja": "所有関係",
      "prompt_rule": "所有関係ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「whose/where/when/非制限」を明確に使わせる。"
    },
    {
      "id": "b1-g052",
      "name_ja": "関係詞応用：where",
      "pattern": "whose/where/when/非制限",
      "function_ja": "場所を説明",
      "prompt_rule": "場所を説明ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「whose/where/when/非制限」を明確に使わせる。"
    },
    {
      "id": "b1-g053",
      "name_ja": "関係詞応用：when",
      "pattern": "whose/where/when/非制限",
      "function_ja": "時を説明",
      "prompt_rule": "時を説明ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「whose/where/when/非制限」を明確に使わせる。"
    },
    {
      "id": "b1-g054",
      "name_ja": "関係詞応用：why",
      "pattern": "whose/where/when/非制限",
      "function_ja": "reason why",
      "prompt_rule": "reason whyことが自然に必要になる、短く実用的な文を作る。ターゲット構文「whose/where/when/非制限」を明確に使わせる。"
    },
    {
      "id": "b1-g055",
      "name_ja": "関係詞応用：非制限 who",
      "pattern": "whose/where/when/非制限",
      "function_ja": "人物への補足",
      "prompt_rule": "人物への補足ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「whose/where/when/非制限」を明確に使わせる。"
    },
    {
      "id": "b1-g056",
      "name_ja": "関係詞応用：非制限 which",
      "pattern": "whose/where/when/非制限",
      "function_ja": "事実・物への補足",
      "prompt_rule": "事実・物への補足ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「whose/where/when/非制限」を明確に使わせる。"
    },
    {
      "id": "b1-g057",
      "name_ja": "関係詞応用：前文を受ける which",
      "pattern": "whose/where/when/非制限",
      "function_ja": "文全体を受ける",
      "prompt_rule": "文全体を受けることが自然に必要になる、短く実用的な文を作る。ターゲット構文「whose/where/when/非制限」を明確に使わせる。"
    },
    {
      "id": "b1-g058",
      "name_ja": "関係詞応用：目的格省略",
      "pattern": "whose/where/when/非制限",
      "function_ja": "自然な省略",
      "prompt_rule": "自然な省略ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「whose/where/when/非制限」を明確に使わせる。"
    },
    {
      "id": "b1-g059",
      "name_ja": "関係詞応用：that不可",
      "pattern": "whose/where/when/非制限",
      "function_ja": "非制限で that を使わない",
      "prompt_rule": "非制限で that を使わないことが自然に必要になる、短く実用的な文を作る。ターゲット構文「whose/where/when/非制限」を明確に使わせる。"
    },
    {
      "id": "b1-g060",
      "name_ja": "関係詞応用：関係詞選択",
      "pattern": "whose/where/when/非制限",
      "function_ja": "who/which/where の使い分け",
      "prompt_rule": "who/which/where の使い分けことが自然に必要になる、短く実用的な文を作る。ターゲット構文「whose/where/when/非制限」を明確に使わせる。"
    },
    {
      "id": "b1-g061",
      "name_ja": "分詞：V-ing前置修飾",
      "pattern": "現在分詞・過去分詞",
      "function_ja": "進行・能動の意味",
      "prompt_rule": "進行・能動の意味ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「現在分詞・過去分詞」を明確に使わせる。"
    },
    {
      "id": "b1-g062",
      "name_ja": "分詞：p.p.前置修飾",
      "pattern": "現在分詞・過去分詞",
      "function_ja": "受動・完了の意味",
      "prompt_rule": "受動・完了の意味ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「現在分詞・過去分詞」を明確に使わせる。"
    },
    {
      "id": "b1-g063",
      "name_ja": "分詞：後置修飾 V-ing",
      "pattern": "現在分詞・過去分詞",
      "function_ja": "名詞を後ろから説明",
      "prompt_rule": "名詞を後ろから説明ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「現在分詞・過去分詞」を明確に使わせる。"
    },
    {
      "id": "b1-g064",
      "name_ja": "分詞：後置修飾 p.p.",
      "pattern": "現在分詞・過去分詞",
      "function_ja": "受動の後置修飾",
      "prompt_rule": "受動の後置修飾ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「現在分詞・過去分詞」を明確に使わせる。"
    },
    {
      "id": "b1-g065",
      "name_ja": "分詞：感情形容詞 -ing",
      "pattern": "現在分詞・過去分詞",
      "function_ja": "物事が感情を起こす",
      "prompt_rule": "物事が感情を起こすことが自然に必要になる、短く実用的な文を作る。ターゲット構文「現在分詞・過去分詞」を明確に使わせる。"
    },
    {
      "id": "b1-g066",
      "name_ja": "分詞：感情形容詞 -ed",
      "pattern": "現在分詞・過去分詞",
      "function_ja": "人が感じる",
      "prompt_rule": "人が感じることが自然に必要になる、短く実用的な文を作る。ターゲット構文「現在分詞・過去分詞」を明確に使わせる。"
    },
    {
      "id": "b1-g067",
      "name_ja": "分詞：see O V-ing",
      "pattern": "現在分詞・過去分詞",
      "function_ja": "動作の途中を知覚",
      "prompt_rule": "動作の途中を知覚ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「現在分詞・過去分詞」を明確に使わせる。"
    },
    {
      "id": "b1-g068",
      "name_ja": "分詞：keep O V-ing",
      "pattern": "現在分詞・過去分詞",
      "function_ja": "状態を継続",
      "prompt_rule": "状態を継続ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「現在分詞・過去分詞」を明確に使わせる。"
    },
    {
      "id": "b1-g069",
      "name_ja": "分詞：have O p.p.",
      "pattern": "現在分詞・過去分詞",
      "function_ja": "物を〜してもらう基礎",
      "prompt_rule": "物を〜してもらう基礎ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「現在分詞・過去分詞」を明確に使わせる。"
    },
    {
      "id": "b1-g070",
      "name_ja": "分詞：分詞と関係詞の書換え",
      "pattern": "現在分詞・過去分詞",
      "function_ja": "簡潔な修飾",
      "prompt_rule": "簡潔な修飾ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「現在分詞・過去分詞」を明確に使わせる。"
    },
    {
      "id": "b1-g071",
      "name_ja": "使役・知覚：make O do",
      "pattern": "make/let/have/get/see/hear",
      "function_ja": "強制・結果",
      "prompt_rule": "強制・結果ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「make/let/have/get/see/hear」を明確に使わせる。"
    },
    {
      "id": "b1-g072",
      "name_ja": "使役・知覚：let O do",
      "pattern": "make/let/have/get/see/hear",
      "function_ja": "許可",
      "prompt_rule": "許可ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「make/let/have/get/see/hear」を明確に使わせる。"
    },
    {
      "id": "b1-g073",
      "name_ja": "使役・知覚：have O do",
      "pattern": "make/let/have/get/see/hear",
      "function_ja": "依頼・手配",
      "prompt_rule": "依頼・手配ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「make/let/have/get/see/hear」を明確に使わせる。"
    },
    {
      "id": "b1-g074",
      "name_ja": "使役・知覚：get O to do",
      "pattern": "make/let/have/get/see/hear",
      "function_ja": "働きかけ",
      "prompt_rule": "働きかけことが自然に必要になる、短く実用的な文を作る。ターゲット構文「make/let/have/get/see/hear」を明確に使わせる。"
    },
    {
      "id": "b1-g075",
      "name_ja": "使役・知覚：have O p.p.",
      "pattern": "make/let/have/get/see/hear",
      "function_ja": "〜してもらう",
      "prompt_rule": "〜してもらうことが自然に必要になる、短く実用的な文を作る。ターゲット構文「make/let/have/get/see/hear」を明確に使わせる。"
    },
    {
      "id": "b1-g076",
      "name_ja": "使役・知覚：get O p.p.",
      "pattern": "make/let/have/get/see/hear",
      "function_ja": "〜してもらう/状態変化",
      "prompt_rule": "〜してもらう/状態変化ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「make/let/have/get/see/hear」を明確に使わせる。"
    },
    {
      "id": "b1-g077",
      "name_ja": "使役・知覚：see O do",
      "pattern": "make/let/have/get/see/hear",
      "function_ja": "動作全体を見る",
      "prompt_rule": "動作全体を見ることが自然に必要になる、短く実用的な文を作る。ターゲット構文「make/let/have/get/see/hear」を明確に使わせる。"
    },
    {
      "id": "b1-g078",
      "name_ja": "使役・知覚：see O doing",
      "pattern": "make/let/have/get/see/hear",
      "function_ja": "途中を見る",
      "prompt_rule": "途中を見ることが自然に必要になる、短く実用的な文を作る。ターゲット構文「make/let/have/get/see/hear」を明確に使わせる。"
    },
    {
      "id": "b1-g079",
      "name_ja": "使役・知覚：hear O do",
      "pattern": "make/let/have/get/see/hear",
      "function_ja": "動作全体を聞く",
      "prompt_rule": "動作全体を聞くことが自然に必要になる、短く実用的な文を作る。ターゲット構文「make/let/have/get/see/hear」を明確に使わせる。"
    },
    {
      "id": "b1-g080",
      "name_ja": "使役・知覚：hear O doing",
      "pattern": "make/let/have/get/see/hear",
      "function_ja": "途中を聞く",
      "prompt_rule": "途中を聞くことが自然に必要になる、短く実用的な文を作る。ターゲット構文「make/let/have/get/see/hear」を明確に使わせる。"
    },
    {
      "id": "b1-g081",
      "name_ja": "助動詞完了：should have",
      "pattern": "should/could/might/must + have p.p.",
      "function_ja": "〜すべきだった",
      "prompt_rule": "〜すべきだったことが自然に必要になる、短く実用的な文を作る。ターゲット構文「should/could/might/must + have p.p.」を明確に使わせる。"
    },
    {
      "id": "b1-g082",
      "name_ja": "助動詞完了：shouldn't have",
      "pattern": "should/could/might/must + have p.p.",
      "function_ja": "〜すべきでなかった",
      "prompt_rule": "〜すべきでなかったことが自然に必要になる、短く実用的な文を作る。ターゲット構文「should/could/might/must + have p.p.」を明確に使わせる。"
    },
    {
      "id": "b1-g083",
      "name_ja": "助動詞完了：could have",
      "pattern": "should/could/might/must + have p.p.",
      "function_ja": "〜できたのに/可能だった",
      "prompt_rule": "〜できたのに/可能だったことが自然に必要になる、短く実用的な文を作る。ターゲット構文「should/could/might/must + have p.p.」を明確に使わせる。"
    },
    {
      "id": "b1-g084",
      "name_ja": "助動詞完了：might have",
      "pattern": "should/could/might/must + have p.p.",
      "function_ja": "〜だったかもしれない",
      "prompt_rule": "〜だったかもしれないことが自然に必要になる、短く実用的な文を作る。ターゲット構文「should/could/might/must + have p.p.」を明確に使わせる。"
    },
    {
      "id": "b1-g085",
      "name_ja": "助動詞完了：must have",
      "pattern": "should/could/might/must + have p.p.",
      "function_ja": "〜だったに違いない",
      "prompt_rule": "〜だったに違いないことが自然に必要になる、短く実用的な文を作る。ターゲット構文「should/could/might/must + have p.p.」を明確に使わせる。"
    },
    {
      "id": "b1-g086",
      "name_ja": "助動詞完了：can't have",
      "pattern": "should/could/might/must + have p.p.",
      "function_ja": "〜だったはずがない",
      "prompt_rule": "〜だったはずがないことが自然に必要になる、短く実用的な文を作る。ターゲット構文「should/could/might/must + have p.p.」を明確に使わせる。"
    },
    {
      "id": "b1-g087",
      "name_ja": "助動詞完了：needn't have",
      "pattern": "should/could/might/must + have p.p.",
      "function_ja": "する必要はなかったのに実際した",
      "prompt_rule": "する必要はなかったのに実際したことが自然に必要になる、短く実用的な文を作る。ターゲット構文「should/could/might/must + have p.p.」を明確に使わせる。"
    },
    {
      "id": "b1-g088",
      "name_ja": "助動詞完了：推量の強さ",
      "pattern": "should/could/might/must + have p.p.",
      "function_ja": "must/might/can't have",
      "prompt_rule": "must/might/can't haveことが自然に必要になる、短く実用的な文を作る。ターゲット構文「should/could/might/must + have p.p.」を明確に使わせる。"
    },
    {
      "id": "b1-g089",
      "name_ja": "助動詞完了：過去の後悔",
      "pattern": "should/could/might/must + have p.p.",
      "function_ja": "should have を使う",
      "prompt_rule": "should have を使うことが自然に必要になる、短く実用的な文を作る。ターゲット構文「should/could/might/must + have p.p.」を明確に使わせる。"
    },
    {
      "id": "b1-g090",
      "name_ja": "助動詞完了：過去の可能性",
      "pattern": "should/could/might/must + have p.p.",
      "function_ja": "could/might have を区別",
      "prompt_rule": "could/might have を区別ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「should/could/might/must + have p.p.」を明確に使わせる。"
    },
    {
      "id": "b1-g091",
      "name_ja": "報告・伝達：say that",
      "pattern": "say/tell/ask・時制の一致",
      "function_ja": "発言内容を伝える",
      "prompt_rule": "発言内容を伝えることが自然に必要になる、短く実用的な文を作る。ターゲット構文「say/tell/ask・時制の一致」を明確に使わせる。"
    },
    {
      "id": "b1-g092",
      "name_ja": "報告・伝達：tell 人 that",
      "pattern": "say/tell/ask・時制の一致",
      "function_ja": "人に伝える",
      "prompt_rule": "人に伝えることが自然に必要になる、短く実用的な文を作る。ターゲット構文「say/tell/ask・時制の一致」を明確に使わせる。"
    },
    {
      "id": "b1-g093",
      "name_ja": "報告・伝達：ask if",
      "pattern": "say/tell/ask・時制の一致",
      "function_ja": "Yes/No疑問を間接話法に",
      "prompt_rule": "Yes/No疑問を間接話法にことが自然に必要になる、短く実用的な文を作る。ターゲット構文「say/tell/ask・時制の一致」を明確に使わせる。"
    },
    {
      "id": "b1-g094",
      "name_ja": "報告・伝達：ask wh-",
      "pattern": "say/tell/ask・時制の一致",
      "function_ja": "疑問詞疑問を間接話法に",
      "prompt_rule": "疑問詞疑問を間接話法にことが自然に必要になる、短く実用的な文を作る。ターゲット構文「say/tell/ask・時制の一致」を明確に使わせる。"
    },
    {
      "id": "b1-g095",
      "name_ja": "報告・伝達：時制の一致",
      "pattern": "say/tell/ask・時制の一致",
      "function_ja": "過去の発言で時制を下げる",
      "prompt_rule": "過去の発言で時制を下げることが自然に必要になる、短く実用的な文を作る。ターゲット構文「say/tell/ask・時制の一致」を明確に使わせる。"
    },
    {
      "id": "b1-g096",
      "name_ja": "報告・伝達：代名詞変化",
      "pattern": "say/tell/ask・時制の一致",
      "function_ja": "話者に合わせて代名詞を変える",
      "prompt_rule": "話者に合わせて代名詞を変えることが自然に必要になる、短く実用的な文を作る。ターゲット構文「say/tell/ask・時制の一致」を明確に使わせる。"
    },
    {
      "id": "b1-g097",
      "name_ja": "報告・伝達：時表現変化",
      "pattern": "say/tell/ask・時制の一致",
      "function_ja": "today→that day など",
      "prompt_rule": "today→that day などことが自然に必要になる、短く実用的な文を作る。ターゲット構文「say/tell/ask・時制の一致」を明確に使わせる。"
    },
    {
      "id": "b1-g098",
      "name_ja": "報告・伝達：命令の伝達",
      "pattern": "say/tell/ask・時制の一致",
      "function_ja": "tell/ask 人 to do",
      "prompt_rule": "tell/ask 人 to doことが自然に必要になる、短く実用的な文を作る。ターゲット構文「say/tell/ask・時制の一致」を明確に使わせる。"
    },
    {
      "id": "b1-g099",
      "name_ja": "報告・伝達：否定命令",
      "pattern": "say/tell/ask・時制の一致",
      "function_ja": "tell 人 not to do",
      "prompt_rule": "tell 人 not to doことが自然に必要になる、短く実用的な文を作る。ターゲット構文「say/tell/ask・時制の一致」を明確に使わせる。"
    },
    {
      "id": "b1-g100",
      "name_ja": "報告・伝達：報告動詞",
      "pattern": "say/tell/ask・時制の一致",
      "function_ja": "explain/mention/announce that",
      "prompt_rule": "explain/mention/announce thatことが自然に必要になる、短く実用的な文を作る。ターゲット構文「say/tell/ask・時制の一致」を明確に使わせる。"
    }
  ],
  "B2": [
    {
      "id": "b2-g001",
      "name_ja": "仮定法過去完了：過去の反実仮想",
      "pattern": "if + had p.p., would have p.p.",
      "function_ja": "過去の事実と異なる仮定",
      "prompt_rule": "過去の事実と異なる仮定ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「if + had p.p., would have p.p.」を明確に使わせる。"
    },
    {
      "id": "b2-g002",
      "name_ja": "仮定法過去完了：後悔",
      "pattern": "if + had p.p., would have p.p.",
      "function_ja": "別の行動なら別結果だった",
      "prompt_rule": "別の行動なら別結果だったことが自然に必要になる、短く実用的な文を作る。ターゲット構文「if + had p.p., would have p.p.」を明確に使わせる。"
    },
    {
      "id": "b2-g003",
      "name_ja": "仮定法過去完了：could have",
      "pattern": "if + had p.p., would have p.p.",
      "function_ja": "可能性・能力の仮定",
      "prompt_rule": "可能性・能力の仮定ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「if + had p.p., would have p.p.」を明確に使わせる。"
    },
    {
      "id": "b2-g004",
      "name_ja": "仮定法過去完了：might have",
      "pattern": "if + had p.p., would have p.p.",
      "function_ja": "起こり得た結果",
      "prompt_rule": "起こり得た結果ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「if + had p.p., would have p.p.」を明確に使わせる。"
    },
    {
      "id": "b2-g005",
      "name_ja": "仮定法過去完了：否定仮定",
      "pattern": "if + had p.p., would have p.p.",
      "function_ja": "if ... hadn't ...",
      "prompt_rule": "if ... hadn't ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「if + had p.p., would have p.p.」を明確に使わせる。"
    },
    {
      "id": "b2-g006",
      "name_ja": "仮定法過去完了：結果節否定",
      "pattern": "if + had p.p., would have p.p.",
      "function_ja": "wouldn't have ...",
      "prompt_rule": "wouldn't have ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「if + had p.p., would have p.p.」を明確に使わせる。"
    },
    {
      "id": "b2-g007",
      "name_ja": "仮定法過去完了：wish + had p.p.",
      "pattern": "if + had p.p., would have p.p.",
      "function_ja": "過去への願望・後悔",
      "prompt_rule": "過去への願望・後悔ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「if + had p.p., would have p.p.」を明確に使わせる。"
    },
    {
      "id": "b2-g008",
      "name_ja": "仮定法過去完了：if only + had p.p.",
      "pattern": "if + had p.p., would have p.p.",
      "function_ja": "強い後悔",
      "prompt_rule": "強い後悔ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「if + had p.p., would have p.p.」を明確に使わせる。"
    },
    {
      "id": "b2-g009",
      "name_ja": "仮定法過去完了：混合仮定法",
      "pattern": "if + had p.p., would have p.p.",
      "function_ja": "過去条件→現在結果",
      "prompt_rule": "過去条件→現在結果ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「if + had p.p., would have p.p.」を明確に使わせる。"
    },
    {
      "id": "b2-g010",
      "name_ja": "仮定法過去完了：条件省略への橋渡し",
      "pattern": "if + had p.p., would have p.p.",
      "function_ja": "Had I ... の基礎",
      "prompt_rule": "Had I ... の基礎ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「if + had p.p., would have p.p.」を明確に使わせる。"
    },
    {
      "id": "b2-g011",
      "name_ja": "分詞構文：同時",
      "pattern": "V-ing / p.p. / having p.p.",
      "function_ja": "〜しながら",
      "prompt_rule": "〜しながらことが自然に必要になる、短く実用的な文を作る。ターゲット構文「V-ing / p.p. / having p.p.」を明確に使わせる。"
    },
    {
      "id": "b2-g012",
      "name_ja": "分詞構文：理由",
      "pattern": "V-ing / p.p. / having p.p.",
      "function_ja": "〜なので",
      "prompt_rule": "〜なのでことが自然に必要になる、短く実用的な文を作る。ターゲット構文「V-ing / p.p. / having p.p.」を明確に使わせる。"
    },
    {
      "id": "b2-g013",
      "name_ja": "分詞構文：時",
      "pattern": "V-ing / p.p. / having p.p.",
      "function_ja": "〜すると/〜したとき",
      "prompt_rule": "〜すると/〜したときことが自然に必要になる、短く実用的な文を作る。ターゲット構文「V-ing / p.p. / having p.p.」を明確に使わせる。"
    },
    {
      "id": "b2-g014",
      "name_ja": "分詞構文：結果",
      "pattern": "V-ing / p.p. / having p.p.",
      "function_ja": "その結果〜",
      "prompt_rule": "その結果〜ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「V-ing / p.p. / having p.p.」を明確に使わせる。"
    },
    {
      "id": "b2-g015",
      "name_ja": "分詞構文：受動",
      "pattern": "V-ing / p.p. / having p.p.",
      "function_ja": "p.p. で受動の意味",
      "prompt_rule": "p.p. で受動の意味ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「V-ing / p.p. / having p.p.」を明確に使わせる。"
    },
    {
      "id": "b2-g016",
      "name_ja": "分詞構文：完了",
      "pattern": "V-ing / p.p. / having p.p.",
      "function_ja": "having p.p. で先行",
      "prompt_rule": "having p.p. で先行ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「V-ing / p.p. / having p.p.」を明確に使わせる。"
    },
    {
      "id": "b2-g017",
      "name_ja": "分詞構文：否定",
      "pattern": "V-ing / p.p. / having p.p.",
      "function_ja": "not V-ing",
      "prompt_rule": "not V-ingことが自然に必要になる、短く実用的な文を作る。ターゲット構文「V-ing / p.p. / having p.p.」を明確に使わせる。"
    },
    {
      "id": "b2-g018",
      "name_ja": "分詞構文：独立分詞構文",
      "pattern": "V-ing / p.p. / having p.p.",
      "function_ja": "主語を明示",
      "prompt_rule": "主語を明示ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「V-ing / p.p. / having p.p.」を明確に使わせる。"
    },
    {
      "id": "b2-g019",
      "name_ja": "分詞構文：接続詞残し",
      "pattern": "V-ing / p.p. / having p.p.",
      "function_ja": "when/while + V-ing",
      "prompt_rule": "when/while + V-ingことが自然に必要になる、短く実用的な文を作る。ターゲット構文「V-ing / p.p. / having p.p.」を明確に使わせる。"
    },
    {
      "id": "b2-g020",
      "name_ja": "分詞構文：主語一致",
      "pattern": "V-ing / p.p. / having p.p.",
      "function_ja": "懸垂分詞を避ける",
      "prompt_rule": "懸垂分詞を避けることが自然に必要になる、短く実用的な文を作る。ターゲット構文「V-ing / p.p. / having p.p.」を明確に使わせる。"
    },
    {
      "id": "b2-g021",
      "name_ja": "関係詞高度：前置詞 + whom",
      "pattern": "前置詞+関係詞 / what / whoever",
      "function_ja": "to whom など",
      "prompt_rule": "to whom などことが自然に必要になる、短く実用的な文を作る。ターゲット構文「前置詞+関係詞 / what / whoever」を明確に使わせる。"
    },
    {
      "id": "b2-g022",
      "name_ja": "関係詞高度：前置詞 + which",
      "pattern": "前置詞+関係詞 / what / whoever",
      "function_ja": "in which など",
      "prompt_rule": "in which などことが自然に必要になる、短く実用的な文を作る。ターゲット構文「前置詞+関係詞 / what / whoever」を明確に使わせる。"
    },
    {
      "id": "b2-g023",
      "name_ja": "関係詞高度：what",
      "pattern": "前置詞+関係詞 / what / whoever",
      "function_ja": "the thing(s) that の意味",
      "prompt_rule": "the thing(s) that の意味ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「前置詞+関係詞 / what / whoever」を明確に使わせる。"
    },
    {
      "id": "b2-g024",
      "name_ja": "関係詞高度：whatever",
      "pattern": "前置詞+関係詞 / what / whoever",
      "function_ja": "何であれ",
      "prompt_rule": "何であれことが自然に必要になる、短く実用的な文を作る。ターゲット構文「前置詞+関係詞 / what / whoever」を明確に使わせる。"
    },
    {
      "id": "b2-g025",
      "name_ja": "関係詞高度：whoever",
      "pattern": "前置詞+関係詞 / what / whoever",
      "function_ja": "誰であれ",
      "prompt_rule": "誰であれことが自然に必要になる、短く実用的な文を作る。ターゲット構文「前置詞+関係詞 / what / whoever」を明確に使わせる。"
    },
    {
      "id": "b2-g026",
      "name_ja": "関係詞高度：whichever",
      "pattern": "前置詞+関係詞 / what / whoever",
      "function_ja": "どちらであれ",
      "prompt_rule": "どちらであれことが自然に必要になる、短く実用的な文を作る。ターゲット構文「前置詞+関係詞 / what / whoever」を明確に使わせる。"
    },
    {
      "id": "b2-g027",
      "name_ja": "関係詞高度：whose 高度",
      "pattern": "前置詞+関係詞 / what / whoever",
      "function_ja": "抽象名詞の所有",
      "prompt_rule": "抽象名詞の所有ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「前置詞+関係詞 / what / whoever」を明確に使わせる。"
    },
    {
      "id": "b2-g028",
      "name_ja": "関係詞高度：数量 + of whom",
      "pattern": "前置詞+関係詞 / what / whoever",
      "function_ja": "many of whom",
      "prompt_rule": "many of whomことが自然に必要になる、短く実用的な文を作る。ターゲット構文「前置詞+関係詞 / what / whoever」を明確に使わせる。"
    },
    {
      "id": "b2-g029",
      "name_ja": "関係詞高度：数量 + of which",
      "pattern": "前置詞+関係詞 / what / whoever",
      "function_ja": "some of which",
      "prompt_rule": "some of whichことが自然に必要になる、短く実用的な文を作る。ターゲット構文「前置詞+関係詞 / what / whoever」を明確に使わせる。"
    },
    {
      "id": "b2-g030",
      "name_ja": "関係詞高度：非制限と前置詞",
      "pattern": "前置詞+関係詞 / what / whoever",
      "function_ja": "補足情報をフォーマルに表す",
      "prompt_rule": "補足情報をフォーマルに表すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「前置詞+関係詞 / what / whoever」を明確に使わせる。"
    },
    {
      "id": "b2-g031",
      "name_ja": "倒置基礎：Never",
      "pattern": "否定語・Only・So/Neither",
      "function_ja": "Never have I ...",
      "prompt_rule": "Never have I ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「否定語・Only・So/Neither」を明確に使わせる。"
    },
    {
      "id": "b2-g032",
      "name_ja": "倒置基礎：Rarely",
      "pattern": "否定語・Only・So/Neither",
      "function_ja": "Rarely do we ...",
      "prompt_rule": "Rarely do we ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「否定語・Only・So/Neither」を明確に使わせる。"
    },
    {
      "id": "b2-g033",
      "name_ja": "倒置基礎：Not only",
      "pattern": "否定語・Only・So/Neither",
      "function_ja": "Not only did ...",
      "prompt_rule": "Not only did ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「否定語・Only・So/Neither」を明確に使わせる。"
    },
    {
      "id": "b2-g034",
      "name_ja": "倒置基礎：Only then",
      "pattern": "否定語・Only・So/Neither",
      "function_ja": "Only then did ...",
      "prompt_rule": "Only then did ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「否定語・Only・So/Neither」を明確に使わせる。"
    },
    {
      "id": "b2-g035",
      "name_ja": "倒置基礎：Only after",
      "pattern": "否定語・Only・So/Neither",
      "function_ja": "Only after ... did ...",
      "prompt_rule": "Only after ... did ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「否定語・Only・So/Neither」を明確に使わせる。"
    },
    {
      "id": "b2-g036",
      "name_ja": "倒置基礎：Under no circumstances",
      "pattern": "否定語・Only・So/Neither",
      "function_ja": "強い否定で倒置",
      "prompt_rule": "強い否定で倒置ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「否定語・Only・So/Neither」を明確に使わせる。"
    },
    {
      "id": "b2-g037",
      "name_ja": "倒置基礎：So + 助動詞 + S",
      "pattern": "否定語・Only・So/Neither",
      "function_ja": "〜もそうだ",
      "prompt_rule": "〜もそうだことが自然に必要になる、短く実用的な文を作る。ターゲット構文「否定語・Only・So/Neither」を明確に使わせる。"
    },
    {
      "id": "b2-g038",
      "name_ja": "倒置基礎：Neither/Nor + 助動詞 + S",
      "pattern": "否定語・Only・So/Neither",
      "function_ja": "〜もそうでない",
      "prompt_rule": "〜もそうでないことが自然に必要になる、短く実用的な文を作る。ターゲット構文「否定語・Only・So/Neither」を明確に使わせる。"
    },
    {
      "id": "b2-g039",
      "name_ja": "倒置基礎：Little did S know",
      "pattern": "否定語・Only・So/Neither",
      "function_ja": "ほとんど知らなかった",
      "prompt_rule": "ほとんど知らなかったことが自然に必要になる、短く実用的な文を作る。ターゲット構文「否定語・Only・So/Neither」を明確に使わせる。"
    },
    {
      "id": "b2-g040",
      "name_ja": "倒置基礎：倒置の助動詞選択",
      "pattern": "否定語・Only・So/Neither",
      "function_ja": "時制に応じたdo/be/have",
      "prompt_rule": "時制に応じたdo/be/haveことが自然に必要になる、短く実用的な文を作る。ターゲット構文「否定語・Only・So/Neither」を明確に使わせる。"
    },
    {
      "id": "b2-g041",
      "name_ja": "強調・焦点：主語強調",
      "pattern": "It is/was ... that / do強調",
      "function_ja": "It was X that ...",
      "prompt_rule": "It was X that ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「It is/was ... that / do強調」を明確に使わせる。"
    },
    {
      "id": "b2-g042",
      "name_ja": "強調・焦点：目的語強調",
      "pattern": "It is/was ... that / do強調",
      "function_ja": "It was X that ...",
      "prompt_rule": "It was X that ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「It is/was ... that / do強調」を明確に使わせる。"
    },
    {
      "id": "b2-g043",
      "name_ja": "強調・焦点：時の強調",
      "pattern": "It is/was ... that / do強調",
      "function_ja": "It was yesterday that ...",
      "prompt_rule": "It was yesterday that ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「It is/was ... that / do強調」を明確に使わせる。"
    },
    {
      "id": "b2-g044",
      "name_ja": "強調・焦点：場所の強調",
      "pattern": "It is/was ... that / do強調",
      "function_ja": "It was there that ...",
      "prompt_rule": "It was there that ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「It is/was ... that / do強調」を明確に使わせる。"
    },
    {
      "id": "b2-g045",
      "name_ja": "強調・焦点：do強調",
      "pattern": "It is/was ... that / do強調",
      "function_ja": "I do agree.",
      "prompt_rule": "I do agree.ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「It is/was ... that / do強調」を明確に使わせる。"
    },
    {
      "id": "b2-g046",
      "name_ja": "強調・焦点：did強調",
      "pattern": "It is/was ... that / do強調",
      "function_ja": "I did call him.",
      "prompt_rule": "I did call him.ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「It is/was ... that / do強調」を明確に使わせる。"
    },
    {
      "id": "b2-g047",
      "name_ja": "強調・焦点：What節強調",
      "pattern": "It is/was ... that / do強調",
      "function_ja": "What I need is ...",
      "prompt_rule": "What I need is ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「It is/was ... that / do強調」を明確に使わせる。"
    },
    {
      "id": "b2-g048",
      "name_ja": "強調・焦点：All I need",
      "pattern": "It is/was ... that / do強調",
      "function_ja": "必要なものを焦点化",
      "prompt_rule": "必要なものを焦点化ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「It is/was ... that / do強調」を明確に使わせる。"
    },
    {
      "id": "b2-g049",
      "name_ja": "強調・焦点：the very",
      "pattern": "It is/was ... that / do強調",
      "function_ja": "まさにその",
      "prompt_rule": "まさにそのことが自然に必要になる、短く実用的な文を作る。ターゲット構文「It is/was ... that / do強調」を明確に使わせる。"
    },
    {
      "id": "b2-g050",
      "name_ja": "強調・焦点：not ... but ...",
      "pattern": "It is/was ... that / do強調",
      "function_ja": "対比による焦点化",
      "prompt_rule": "対比による焦点化ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「It is/was ... that / do強調」を明確に使わせる。"
    },
    {
      "id": "b2-g051",
      "name_ja": "名詞節高度：whether節主語",
      "pattern": "whether/that/wh節・同格",
      "function_ja": "Whether ... is ...",
      "prompt_rule": "Whether ... is ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「whether/that/wh節・同格」を明確に使わせる。"
    },
    {
      "id": "b2-g052",
      "name_ja": "名詞節高度：whether or not",
      "pattern": "whether/that/wh節・同格",
      "function_ja": "〜かどうかにかかわらず",
      "prompt_rule": "〜かどうかにかかわらずことが自然に必要になる、短く実用的な文を作る。ターゲット構文「whether/that/wh節・同格」を明確に使わせる。"
    },
    {
      "id": "b2-g053",
      "name_ja": "名詞節高度：that節主語",
      "pattern": "whether/that/wh節・同格",
      "function_ja": "The fact that ...",
      "prompt_rule": "The fact that ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「whether/that/wh節・同格」を明確に使わせる。"
    },
    {
      "id": "b2-g054",
      "name_ja": "名詞節高度：同格that",
      "pattern": "whether/that/wh節・同格",
      "function_ja": "the idea that ...",
      "prompt_rule": "the idea that ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「whether/that/wh節・同格」を明確に使わせる。"
    },
    {
      "id": "b2-g055",
      "name_ja": "名詞節高度：疑問詞 + to不定詞",
      "pattern": "whether/that/wh節・同格",
      "function_ja": "what to do",
      "prompt_rule": "what to doことが自然に必要になる、短く実用的な文を作る。ターゲット構文「whether/that/wh節・同格」を明確に使わせる。"
    },
    {
      "id": "b2-g056",
      "name_ja": "名詞節高度：whoever節",
      "pattern": "whether/that/wh節・同格",
      "function_ja": "誰であれ〜する人",
      "prompt_rule": "誰であれ〜する人ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「whether/that/wh節・同格」を明確に使わせる。"
    },
    {
      "id": "b2-g057",
      "name_ja": "名詞節高度：whatever節",
      "pattern": "whether/that/wh節・同格",
      "function_ja": "何であれ〜するもの",
      "prompt_rule": "何であれ〜するものことが自然に必要になる、短く実用的な文を作る。ターゲット構文「whether/that/wh節・同格」を明確に使わせる。"
    },
    {
      "id": "b2-g058",
      "name_ja": "名詞節高度：how節",
      "pattern": "whether/that/wh節・同格",
      "function_ja": "どのように〜するか",
      "prompt_rule": "どのように〜するかことが自然に必要になる、短く実用的な文を作る。ターゲット構文「whether/that/wh節・同格」を明確に使わせる。"
    },
    {
      "id": "b2-g059",
      "name_ja": "名詞節高度：why節",
      "pattern": "whether/that/wh節・同格",
      "function_ja": "なぜ〜なのか",
      "prompt_rule": "なぜ〜なのかことが自然に必要になる、短く実用的な文を作る。ターゲット構文「whether/that/wh節・同格」を明確に使わせる。"
    },
    {
      "id": "b2-g060",
      "name_ja": "名詞節高度：名詞節の語順",
      "pattern": "whether/that/wh節・同格",
      "function_ja": "平叙文語順",
      "prompt_rule": "平叙文語順ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「whether/that/wh節・同格」を明確に使わせる。"
    },
    {
      "id": "b2-g061",
      "name_ja": "受動態高度：現在完了受動",
      "pattern": "完了・進行・二重目的語・知覚",
      "function_ja": "has been p.p.",
      "prompt_rule": "has been p.p.ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「完了・進行・二重目的語・知覚」を明確に使わせる。"
    },
    {
      "id": "b2-g062",
      "name_ja": "受動態高度：過去完了受動",
      "pattern": "完了・進行・二重目的語・知覚",
      "function_ja": "had been p.p.",
      "prompt_rule": "had been p.p.ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「完了・進行・二重目的語・知覚」を明確に使わせる。"
    },
    {
      "id": "b2-g063",
      "name_ja": "受動態高度：進行受動",
      "pattern": "完了・進行・二重目的語・知覚",
      "function_ja": "is being p.p.",
      "prompt_rule": "is being p.p.ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「完了・進行・二重目的語・知覚」を明確に使わせる。"
    },
    {
      "id": "b2-g064",
      "name_ja": "受動態高度：未来受動",
      "pattern": "完了・進行・二重目的語・知覚",
      "function_ja": "will be p.p.",
      "prompt_rule": "will be p.p.ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「完了・進行・二重目的語・知覚」を明確に使わせる。"
    },
    {
      "id": "b2-g065",
      "name_ja": "受動態高度：助動詞完了受動",
      "pattern": "完了・進行・二重目的語・知覚",
      "function_ja": "should have been p.p.",
      "prompt_rule": "should have been p.p.ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「完了・進行・二重目的語・知覚」を明確に使わせる。"
    },
    {
      "id": "b2-g066",
      "name_ja": "受動態高度：SVOO受動",
      "pattern": "完了・進行・二重目的語・知覚",
      "function_ja": "He was given ...",
      "prompt_rule": "He was given ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「完了・進行・二重目的語・知覚」を明確に使わせる。"
    },
    {
      "id": "b2-g067",
      "name_ja": "受動態高度：目的語を主語化",
      "pattern": "完了・進行・二重目的語・知覚",
      "function_ja": "A book was given to him",
      "prompt_rule": "A book was given to himことが自然に必要になる、短く実用的な文を作る。ターゲット構文「完了・進行・二重目的語・知覚」を明確に使わせる。"
    },
    {
      "id": "b2-g068",
      "name_ja": "受動態高度：知覚受動",
      "pattern": "完了・進行・二重目的語・知覚",
      "function_ja": "was seen to do",
      "prompt_rule": "was seen to doことが自然に必要になる、短く実用的な文を作る。ターゲット構文「完了・進行・二重目的語・知覚」を明確に使わせる。"
    },
    {
      "id": "b2-g069",
      "name_ja": "受動態高度：使役受動",
      "pattern": "完了・進行・二重目的語・知覚",
      "function_ja": "was made to do",
      "prompt_rule": "was made to doことが自然に必要になる、短く実用的な文を作る。ターゲット構文「完了・進行・二重目的語・知覚」を明確に使わせる。"
    },
    {
      "id": "b2-g070",
      "name_ja": "受動態高度：by以外の前置詞",
      "pattern": "完了・進行・二重目的語・知覚",
      "function_ja": "be known for/to/as",
      "prompt_rule": "be known for/to/asことが自然に必要になる、短く実用的な文を作る。ターゲット構文「完了・進行・二重目的語・知覚」を明確に使わせる。"
    },
    {
      "id": "b2-g071",
      "name_ja": "動詞構文・補文：remember doing",
      "pattern": "remember/stop/try/regret/mean",
      "function_ja": "したことを覚えている",
      "prompt_rule": "したことを覚えていることが自然に必要になる、短く実用的な文を作る。ターゲット構文「remember/stop/try/regret/mean」を明確に使わせる。"
    },
    {
      "id": "b2-g072",
      "name_ja": "動詞構文・補文：remember to do",
      "pattern": "remember/stop/try/regret/mean",
      "function_ja": "忘れずにする",
      "prompt_rule": "忘れずにすることが自然に必要になる、短く実用的な文を作る。ターゲット構文「remember/stop/try/regret/mean」を明確に使わせる。"
    },
    {
      "id": "b2-g073",
      "name_ja": "動詞構文・補文：stop doing",
      "pattern": "remember/stop/try/regret/mean",
      "function_ja": "行為をやめる",
      "prompt_rule": "行為をやめることが自然に必要になる、短く実用的な文を作る。ターゲット構文「remember/stop/try/regret/mean」を明確に使わせる。"
    },
    {
      "id": "b2-g074",
      "name_ja": "動詞構文・補文：stop to do",
      "pattern": "remember/stop/try/regret/mean",
      "function_ja": "〜するため立ち止まる",
      "prompt_rule": "〜するため立ち止まることが自然に必要になる、短く実用的な文を作る。ターゲット構文「remember/stop/try/regret/mean」を明確に使わせる。"
    },
    {
      "id": "b2-g075",
      "name_ja": "動詞構文・補文：try doing",
      "pattern": "remember/stop/try/regret/mean",
      "function_ja": "試しにしてみる",
      "prompt_rule": "試しにしてみることが自然に必要になる、短く実用的な文を作る。ターゲット構文「remember/stop/try/regret/mean」を明確に使わせる。"
    },
    {
      "id": "b2-g076",
      "name_ja": "動詞構文・補文：try to do",
      "pattern": "remember/stop/try/regret/mean",
      "function_ja": "努力してする",
      "prompt_rule": "努力してすることが自然に必要になる、短く実用的な文を作る。ターゲット構文「remember/stop/try/regret/mean」を明確に使わせる。"
    },
    {
      "id": "b2-g077",
      "name_ja": "動詞構文・補文：regret doing",
      "pattern": "remember/stop/try/regret/mean",
      "function_ja": "したことを後悔",
      "prompt_rule": "したことを後悔ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「remember/stop/try/regret/mean」を明確に使わせる。"
    },
    {
      "id": "b2-g078",
      "name_ja": "動詞構文・補文：regret to say",
      "pattern": "remember/stop/try/regret/mean",
      "function_ja": "残念ながら言う",
      "prompt_rule": "残念ながら言うことが自然に必要になる、短く実用的な文を作る。ターゲット構文「remember/stop/try/regret/mean」を明確に使わせる。"
    },
    {
      "id": "b2-g079",
      "name_ja": "動詞構文・補文：mean doing",
      "pattern": "remember/stop/try/regret/mean",
      "function_ja": "〜することを意味する",
      "prompt_rule": "〜することを意味することが自然に必要になる、短く実用的な文を作る。ターゲット構文「remember/stop/try/regret/mean」を明確に使わせる。"
    },
    {
      "id": "b2-g080",
      "name_ja": "動詞構文・補文：mean to do",
      "pattern": "remember/stop/try/regret/mean",
      "function_ja": "〜するつもりである",
      "prompt_rule": "〜するつもりであることが自然に必要になる、短く実用的な文を作る。ターゲット構文「remember/stop/try/regret/mean」を明確に使わせる。"
    },
    {
      "id": "b2-g081",
      "name_ja": "譲歩・対比：although",
      "pattern": "although/even though/despite/in spite of/whereas",
      "function_ja": "節で譲歩",
      "prompt_rule": "節で譲歩ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「although/even though/despite/in spite of/whereas」を明確に使わせる。"
    },
    {
      "id": "b2-g082",
      "name_ja": "譲歩・対比：even though",
      "pattern": "although/even though/despite/in spite of/whereas",
      "function_ja": "強い譲歩",
      "prompt_rule": "強い譲歩ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「although/even though/despite/in spite of/whereas」を明確に使わせる。"
    },
    {
      "id": "b2-g083",
      "name_ja": "譲歩・対比：despite + 名詞",
      "pattern": "although/even though/despite/in spite of/whereas",
      "function_ja": "名詞句で譲歩",
      "prompt_rule": "名詞句で譲歩ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「although/even though/despite/in spite of/whereas」を明確に使わせる。"
    },
    {
      "id": "b2-g084",
      "name_ja": "譲歩・対比：despite + V-ing",
      "pattern": "although/even though/despite/in spite of/whereas",
      "function_ja": "動名詞で譲歩",
      "prompt_rule": "動名詞で譲歩ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「although/even though/despite/in spite of/whereas」を明確に使わせる。"
    },
    {
      "id": "b2-g085",
      "name_ja": "譲歩・対比：in spite of",
      "pattern": "although/even though/despite/in spite of/whereas",
      "function_ja": "〜にもかかわらず",
      "prompt_rule": "〜にもかかわらずことが自然に必要になる、短く実用的な文を作る。ターゲット構文「although/even though/despite/in spite of/whereas」を明確に使わせる。"
    },
    {
      "id": "b2-g086",
      "name_ja": "譲歩・対比：whereas",
      "pattern": "although/even though/despite/in spite of/whereas",
      "function_ja": "二つを対比",
      "prompt_rule": "二つを対比ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「although/even though/despite/in spite of/whereas」を明確に使わせる。"
    },
    {
      "id": "b2-g087",
      "name_ja": "譲歩・対比：while 対比",
      "pattern": "although/even though/despite/in spite of/whereas",
      "function_ja": "一方で",
      "prompt_rule": "一方でことが自然に必要になる、短く実用的な文を作る。ターゲット構文「although/even though/despite/in spite of/whereas」を明確に使わせる。"
    },
    {
      "id": "b2-g088",
      "name_ja": "譲歩・対比：however + 形容詞",
      "pattern": "although/even though/despite/in spite of/whereas",
      "function_ja": "どれほど〜でも",
      "prompt_rule": "どれほど〜でもことが自然に必要になる、短く実用的な文を作る。ターゲット構文「although/even though/despite/in spite of/whereas」を明確に使わせる。"
    },
    {
      "id": "b2-g089",
      "name_ja": "譲歩・対比：no matter how",
      "pattern": "although/even though/despite/in spite of/whereas",
      "function_ja": "どれほど〜でも",
      "prompt_rule": "どれほど〜でもことが自然に必要になる、短く実用的な文を作る。ターゲット構文「although/even though/despite/in spite of/whereas」を明確に使わせる。"
    },
    {
      "id": "b2-g090",
      "name_ja": "譲歩・対比：regardless of",
      "pattern": "although/even though/despite/in spite of/whereas",
      "function_ja": "〜に関係なく",
      "prompt_rule": "〜に関係なくことが自然に必要になる、短く実用的な文を作る。ターゲット構文「although/even though/despite/in spite of/whereas」を明確に使わせる。"
    },
    {
      "id": "b2-g091",
      "name_ja": "結果・程度・目的：so + 形容詞 + that",
      "pattern": "so/such/too/enough/so that/in order that",
      "function_ja": "とても〜なので",
      "prompt_rule": "とても〜なのでことが自然に必要になる、短く実用的な文を作る。ターゲット構文「so/such/too/enough/so that/in order that」を明確に使わせる。"
    },
    {
      "id": "b2-g092",
      "name_ja": "結果・程度・目的：such + 名詞 + that",
      "pattern": "so/such/too/enough/so that/in order that",
      "function_ja": "とても〜な…なので",
      "prompt_rule": "とても〜な…なのでことが自然に必要になる、短く実用的な文を作る。ターゲット構文「so/such/too/enough/so that/in order that」を明確に使わせる。"
    },
    {
      "id": "b2-g093",
      "name_ja": "結果・程度・目的：too ... to",
      "pattern": "so/such/too/enough/so that/in order that",
      "function_ja": "〜すぎてできない",
      "prompt_rule": "〜すぎてできないことが自然に必要になる、短く実用的な文を作る。ターゲット構文「so/such/too/enough/so that/in order that」を明確に使わせる。"
    },
    {
      "id": "b2-g094",
      "name_ja": "結果・程度・目的：enough to",
      "pattern": "so/such/too/enough/so that/in order that",
      "function_ja": "十分〜して",
      "prompt_rule": "十分〜してことが自然に必要になる、短く実用的な文を作る。ターゲット構文「so/such/too/enough/so that/in order that」を明確に使わせる。"
    },
    {
      "id": "b2-g095",
      "name_ja": "結果・程度・目的：so that can",
      "pattern": "so/such/too/enough/so that/in order that",
      "function_ja": "〜できるように",
      "prompt_rule": "〜できるようにことが自然に必要になる、短く実用的な文を作る。ターゲット構文「so/such/too/enough/so that/in order that」を明確に使わせる。"
    },
    {
      "id": "b2-g096",
      "name_ja": "結果・程度・目的：so that will",
      "pattern": "so/such/too/enough/so that/in order that",
      "function_ja": "〜するように",
      "prompt_rule": "〜するようにことが自然に必要になる、短く実用的な文を作る。ターゲット構文「so/such/too/enough/so that/in order that」を明確に使わせる。"
    },
    {
      "id": "b2-g097",
      "name_ja": "結果・程度・目的：in order that",
      "pattern": "so/such/too/enough/so that/in order that",
      "function_ja": "フォーマルな目的",
      "prompt_rule": "フォーマルな目的ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「so/such/too/enough/so that/in order that」を明確に使わせる。"
    },
    {
      "id": "b2-g098",
      "name_ja": "結果・程度・目的：for + 名詞 + to",
      "pattern": "so/such/too/enough/so that/in order that",
      "function_ja": "意味上の主語",
      "prompt_rule": "意味上の主語ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「so/such/too/enough/so that/in order that」を明確に使わせる。"
    },
    {
      "id": "b2-g099",
      "name_ja": "結果・程度・目的：so ... as to",
      "pattern": "so/such/too/enough/so that/in order that",
      "function_ja": "結果・程度のフォーマル表現",
      "prompt_rule": "結果・程度のフォーマル表現ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「so/such/too/enough/so that/in order that」を明確に使わせる。"
    },
    {
      "id": "b2-g100",
      "name_ja": "結果・程度・目的：only to do",
      "pattern": "so/such/too/enough/so that/in order that",
      "function_ja": "結果として結局〜",
      "prompt_rule": "結果として結局〜ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「so/such/too/enough/so that/in order that」を明確に使わせる。"
    }
  ],
  "C1": [
    {
      "id": "c1-g001",
      "name_ja": "高度な倒置：Had I known",
      "pattern": "条件省略・否定表現・場所表現",
      "function_ja": "if省略の過去完了",
      "prompt_rule": "if省略の過去完了ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「条件省略・否定表現・場所表現」を明確に使わせる。"
    },
    {
      "id": "c1-g002",
      "name_ja": "高度な倒置：Were I to",
      "pattern": "条件省略・否定表現・場所表現",
      "function_ja": "仮定法未来的な条件",
      "prompt_rule": "仮定法未来的な条件ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「条件省略・否定表現・場所表現」を明確に使わせる。"
    },
    {
      "id": "c1-g003",
      "name_ja": "高度な倒置：Should you need",
      "pattern": "条件省略・否定表現・場所表現",
      "function_ja": "丁寧な条件",
      "prompt_rule": "丁寧な条件ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「条件省略・否定表現・場所表現」を明確に使わせる。"
    },
    {
      "id": "c1-g004",
      "name_ja": "高度な倒置：No sooner ... than",
      "pattern": "条件省略・否定表現・場所表現",
      "function_ja": "〜するとすぐ",
      "prompt_rule": "〜するとすぐことが自然に必要になる、短く実用的な文を作る。ターゲット構文「条件省略・否定表現・場所表現」を明確に使わせる。"
    },
    {
      "id": "c1-g005",
      "name_ja": "高度な倒置：Hardly ... when",
      "pattern": "条件省略・否定表現・場所表現",
      "function_ja": "〜した途端",
      "prompt_rule": "〜した途端ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「条件省略・否定表現・場所表現」を明確に使わせる。"
    },
    {
      "id": "c1-g006",
      "name_ja": "高度な倒置：Scarcely ... when",
      "pattern": "条件省略・否定表現・場所表現",
      "function_ja": "〜するや否や",
      "prompt_rule": "〜するや否やことが自然に必要になる、短く実用的な文を作る。ターゲット構文「条件省略・否定表現・場所表現」を明確に使わせる。"
    },
    {
      "id": "c1-g007",
      "name_ja": "高度な倒置：Not until",
      "pattern": "条件省略・否定表現・場所表現",
      "function_ja": "〜して初めて",
      "prompt_rule": "〜して初めてことが自然に必要になる、短く実用的な文を作る。ターゲット構文「条件省略・否定表現・場所表現」を明確に使わせる。"
    },
    {
      "id": "c1-g008",
      "name_ja": "高度な倒置：On no account",
      "pattern": "条件省略・否定表現・場所表現",
      "function_ja": "決して〜ない",
      "prompt_rule": "決して〜ないことが自然に必要になる、短く実用的な文を作る。ターゲット構文「条件省略・否定表現・場所表現」を明確に使わせる。"
    },
    {
      "id": "c1-g009",
      "name_ja": "高度な倒置：Nowhere",
      "pattern": "条件省略・否定表現・場所表現",
      "function_ja": "どこにも〜ない",
      "prompt_rule": "どこにも〜ないことが自然に必要になる、短く実用的な文を作る。ターゲット構文「条件省略・否定表現・場所表現」を明確に使わせる。"
    },
    {
      "id": "c1-g010",
      "name_ja": "高度な倒置：場所句倒置",
      "pattern": "条件省略・否定表現・場所表現",
      "function_ja": "Here comes / On the hill stood ...",
      "prompt_rule": "Here comes / On the hill stood ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「条件省略・否定表現・場所表現」を明確に使わせる。"
    },
    {
      "id": "c1-g011",
      "name_ja": "仮定・願望高度：but for",
      "pattern": "but for/otherwise/as if/would rather",
      "function_ja": "〜がなければ",
      "prompt_rule": "〜がなければことが自然に必要になる、短く実用的な文を作る。ターゲット構文「but for/otherwise/as if/would rather」を明確に使わせる。"
    },
    {
      "id": "c1-g012",
      "name_ja": "仮定・願望高度：without",
      "pattern": "but for/otherwise/as if/would rather",
      "function_ja": "〜がなければ",
      "prompt_rule": "〜がなければことが自然に必要になる、短く実用的な文を作る。ターゲット構文「but for/otherwise/as if/would rather」を明確に使わせる。"
    },
    {
      "id": "c1-g013",
      "name_ja": "仮定・願望高度：otherwise",
      "pattern": "but for/otherwise/as if/would rather",
      "function_ja": "そうでなければ",
      "prompt_rule": "そうでなければことが自然に必要になる、短く実用的な文を作る。ターゲット構文「but for/otherwise/as if/would rather」を明確に使わせる。"
    },
    {
      "id": "c1-g014",
      "name_ja": "仮定・願望高度：as if + 過去",
      "pattern": "but for/otherwise/as if/would rather",
      "function_ja": "まるで今〜であるかのよう",
      "prompt_rule": "まるで今〜であるかのようことが自然に必要になる、短く実用的な文を作る。ターゲット構文「but for/otherwise/as if/would rather」を明確に使わせる。"
    },
    {
      "id": "c1-g015",
      "name_ja": "仮定・願望高度：as if + 過去完了",
      "pattern": "but for/otherwise/as if/would rather",
      "function_ja": "まるで過去に〜したかのよう",
      "prompt_rule": "まるで過去に〜したかのようことが自然に必要になる、短く実用的な文を作る。ターゲット構文「but for/otherwise/as if/would rather」を明確に使わせる。"
    },
    {
      "id": "c1-g016",
      "name_ja": "仮定・願望高度：would rather + S + 過去",
      "pattern": "but for/otherwise/as if/would rather",
      "function_ja": "人に〜してほしい",
      "prompt_rule": "人に〜してほしいことが自然に必要になる、短く実用的な文を作る。ターゲット構文「but for/otherwise/as if/would rather」を明確に使わせる。"
    },
    {
      "id": "c1-g017",
      "name_ja": "仮定・願望高度：would rather + have p.p.",
      "pattern": "but for/otherwise/as if/would rather",
      "function_ja": "過去に別選択を望む",
      "prompt_rule": "過去に別選択を望むことが自然に必要になる、短く実用的な文を作る。ターゲット構文「but for/otherwise/as if/would rather」を明確に使わせる。"
    },
    {
      "id": "c1-g018",
      "name_ja": "仮定・願望高度：wish + would",
      "pattern": "but for/otherwise/as if/would rather",
      "function_ja": "相手・状況の変化を望む",
      "prompt_rule": "相手・状況の変化を望むことが自然に必要になる、短く実用的な文を作る。ターゲット構文「but for/otherwise/as if/would rather」を明確に使わせる。"
    },
    {
      "id": "c1-g019",
      "name_ja": "仮定・願望高度：if it were not for",
      "pattern": "but for/otherwise/as if/would rather",
      "function_ja": "現在の支えがなければ",
      "prompt_rule": "現在の支えがなければことが自然に必要になる、短く実用的な文を作る。ターゲット構文「but for/otherwise/as if/would rather」を明確に使わせる。"
    },
    {
      "id": "c1-g020",
      "name_ja": "仮定・願望高度：if it had not been for",
      "pattern": "but for/otherwise/as if/would rather",
      "function_ja": "過去の支えがなければ",
      "prompt_rule": "過去の支えがなければことが自然に必要になる、短く実用的な文を作る。ターゲット構文「but for/otherwise/as if/would rather」を明確に使わせる。"
    },
    {
      "id": "c1-g021",
      "name_ja": "譲歩高度：much as",
      "pattern": "much as / adjective as / whether ... or",
      "function_ja": "〜ではあるが",
      "prompt_rule": "〜ではあるがことが自然に必要になる、短く実用的な文を作る。ターゲット構文「much as / adjective as / whether ... or」を明確に使わせる。"
    },
    {
      "id": "c1-g022",
      "name_ja": "譲歩高度：形容詞 + as + S + V",
      "pattern": "much as / adjective as / whether ... or",
      "function_ja": "〜ではあるが",
      "prompt_rule": "〜ではあるがことが自然に必要になる、短く実用的な文を作る。ターゲット構文「much as / adjective as / whether ... or」を明確に使わせる。"
    },
    {
      "id": "c1-g023",
      "name_ja": "譲歩高度：名詞 + as + S + V",
      "pattern": "much as / adjective as / whether ... or",
      "function_ja": "〜ではあるが",
      "prompt_rule": "〜ではあるがことが自然に必要になる、短く実用的な文を作る。ターゲット構文「much as / adjective as / whether ... or」を明確に使わせる。"
    },
    {
      "id": "c1-g024",
      "name_ja": "譲歩高度：whether ... or ...",
      "pattern": "much as / adjective as / whether ... or",
      "function_ja": "〜であろうとなかろうと",
      "prompt_rule": "〜であろうとなかろうとことが自然に必要になる、短く実用的な文を作る。ターゲット構文「much as / adjective as / whether ... or」を明確に使わせる。"
    },
    {
      "id": "c1-g025",
      "name_ja": "譲歩高度：come what may",
      "pattern": "much as / adjective as / whether ... or",
      "function_ja": "何が起ころうとも",
      "prompt_rule": "何が起ころうともことが自然に必要になる、短く実用的な文を作る。ターゲット構文「much as / adjective as / whether ... or」を明確に使わせる。"
    },
    {
      "id": "c1-g026",
      "name_ja": "譲歩高度：however + 副詞",
      "pattern": "much as / adjective as / whether ... or",
      "function_ja": "どんなに〜にしても",
      "prompt_rule": "どんなに〜にしてもことが自然に必要になる、短く実用的な文を作る。ターゲット構文「much as / adjective as / whether ... or」を明確に使わせる。"
    },
    {
      "id": "c1-g027",
      "name_ja": "譲歩高度：whatever the reason",
      "pattern": "much as / adjective as / whether ... or",
      "function_ja": "理由が何であれ",
      "prompt_rule": "理由が何であれことが自然に必要になる、短く実用的な文を作る。ターゲット構文「much as / adjective as / whether ... or」を明確に使わせる。"
    },
    {
      "id": "c1-g028",
      "name_ja": "譲歩高度：for all",
      "pattern": "much as / adjective as / whether ... or",
      "function_ja": "〜にもかかわらず",
      "prompt_rule": "〜にもかかわらずことが自然に必要になる、短く実用的な文を作る。ターゲット構文「much as / adjective as / whether ... or」を明確に使わせる。"
    },
    {
      "id": "c1-g029",
      "name_ja": "譲歩高度：notwithstanding",
      "pattern": "much as / adjective as / whether ... or",
      "function_ja": "〜にもかかわらず",
      "prompt_rule": "〜にもかかわらずことが自然に必要になる、短く実用的な文を作る。ターゲット構文「much as / adjective as / whether ... or」を明確に使わせる。"
    },
    {
      "id": "c1-g030",
      "name_ja": "譲歩高度：even if it means",
      "pattern": "much as / adjective as / whether ... or",
      "function_ja": "たとえ〜することになっても",
      "prompt_rule": "たとえ〜することになってもことが自然に必要になる、短く実用的な文を作る。ターゲット構文「much as / adjective as / whether ... or」を明確に使わせる。"
    },
    {
      "id": "c1-g031",
      "name_ja": "省略・代用：I think so",
      "pattern": "so/not/do so/one/that/those/ellipsis",
      "function_ja": "that節の代用",
      "prompt_rule": "that節の代用ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「so/not/do so/one/that/those/ellipsis」を明確に使わせる。"
    },
    {
      "id": "c1-g032",
      "name_ja": "省略・代用：I hope not",
      "pattern": "so/not/do so/one/that/those/ellipsis",
      "function_ja": "否定内容の代用",
      "prompt_rule": "否定内容の代用ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「so/not/do so/one/that/those/ellipsis」を明確に使わせる。"
    },
    {
      "id": "c1-g033",
      "name_ja": "省略・代用：do so",
      "pattern": "so/not/do so/one/that/those/ellipsis",
      "function_ja": "動詞句の代用",
      "prompt_rule": "動詞句の代用ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「so/not/do so/one/that/those/ellipsis」を明確に使わせる。"
    },
    {
      "id": "c1-g034",
      "name_ja": "省略・代用：one/ones",
      "pattern": "so/not/do so/one/that/those/ellipsis",
      "function_ja": "名詞の代用",
      "prompt_rule": "名詞の代用ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「so/not/do so/one/that/those/ellipsis」を明確に使わせる。"
    },
    {
      "id": "c1-g035",
      "name_ja": "省略・代用：that/those",
      "pattern": "so/not/do so/one/that/those/ellipsis",
      "function_ja": "比較で名詞を代用",
      "prompt_rule": "比較で名詞を代用ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「so/not/do so/one/that/those/ellipsis」を明確に使わせる。"
    },
    {
      "id": "c1-g036",
      "name_ja": "省略・代用：if necessary",
      "pattern": "so/not/do so/one/that/those/ellipsis",
      "function_ja": "主語+be省略",
      "prompt_rule": "主語+be省略ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「so/not/do so/one/that/those/ellipsis」を明確に使わせる。"
    },
    {
      "id": "c1-g037",
      "name_ja": "省略・代用：when possible",
      "pattern": "so/not/do so/one/that/those/ellipsis",
      "function_ja": "主語+be省略",
      "prompt_rule": "主語+be省略ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「so/not/do so/one/that/those/ellipsis」を明確に使わせる。"
    },
    {
      "id": "c1-g038",
      "name_ja": "省略・代用：than expected",
      "pattern": "so/not/do so/one/that/those/ellipsis",
      "function_ja": "比較節の省略",
      "prompt_rule": "比較節の省略ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「so/not/do so/one/that/those/ellipsis」を明確に使わせる。"
    },
    {
      "id": "c1-g039",
      "name_ja": "省略・代用：as usual",
      "pattern": "so/not/do so/one/that/those/ellipsis",
      "function_ja": "節の省略を含む定型",
      "prompt_rule": "節の省略を含む定型ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「so/not/do so/one/that/those/ellipsis」を明確に使わせる。"
    },
    {
      "id": "c1-g040",
      "name_ja": "省略・代用：stripping",
      "pattern": "so/not/do so/one/that/those/ellipsis",
      "function_ja": "and/but後の反復要素省略",
      "prompt_rule": "and/but後の反復要素省略ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「so/not/do so/one/that/those/ellipsis」を明確に使わせる。"
    },
    {
      "id": "c1-g041",
      "name_ja": "名詞化・フォーマル構文：decision to do",
      "pattern": "名詞化 / with構文 / apposition",
      "function_ja": "動詞を名詞化",
      "prompt_rule": "動詞を名詞化ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「名詞化 / with構文 / apposition」を明確に使わせる。"
    },
    {
      "id": "c1-g042",
      "name_ja": "名詞化・フォーマル構文：failure to do",
      "pattern": "名詞化 / with構文 / apposition",
      "function_ja": "否定的結果の名詞化",
      "prompt_rule": "否定的結果の名詞化ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「名詞化 / with構文 / apposition」を明確に使わせる。"
    },
    {
      "id": "c1-g043",
      "name_ja": "名詞化・フォーマル構文：the fact that",
      "pattern": "名詞化 / with構文 / apposition",
      "function_ja": "事実を名詞化",
      "prompt_rule": "事実を名詞化ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「名詞化 / with構文 / apposition」を明確に使わせる。"
    },
    {
      "id": "c1-g044",
      "name_ja": "名詞化・フォーマル構文：with + O + C",
      "pattern": "名詞化 / with構文 / apposition",
      "function_ja": "付帯状況",
      "prompt_rule": "付帯状況ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「名詞化 / with構文 / apposition」を明確に使わせる。"
    },
    {
      "id": "c1-g045",
      "name_ja": "名詞化・フォーマル構文：with + O + V-ing",
      "pattern": "名詞化 / with構文 / apposition",
      "function_ja": "能動の付帯状況",
      "prompt_rule": "能動の付帯状況ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「名詞化 / with構文 / apposition」を明確に使わせる。"
    },
    {
      "id": "c1-g046",
      "name_ja": "名詞化・フォーマル構文：with + O + p.p.",
      "pattern": "名詞化 / with構文 / apposition",
      "function_ja": "受動の付帯状況",
      "prompt_rule": "受動の付帯状況ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「名詞化 / with構文 / apposition」を明確に使わせる。"
    },
    {
      "id": "c1-g047",
      "name_ja": "名詞化・フォーマル構文：同格名詞句",
      "pattern": "名詞化 / with構文 / apposition",
      "function_ja": "説明を同格で追加",
      "prompt_rule": "説明を同格で追加ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「名詞化 / with構文 / apposition」を明確に使わせる。"
    },
    {
      "id": "c1-g048",
      "name_ja": "名詞化・フォーマル構文：there being",
      "pattern": "名詞化 / with構文 / apposition",
      "function_ja": "there構文の動名詞化",
      "prompt_rule": "there構文の動名詞化ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「名詞化 / with構文 / apposition」を明確に使わせる。"
    },
    {
      "id": "c1-g049",
      "name_ja": "名詞化・フォーマル構文：for there to be",
      "pattern": "名詞化 / with構文 / apposition",
      "function_ja": "there構文の不定詞化",
      "prompt_rule": "there構文の不定詞化ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「名詞化 / with構文 / apposition」を明確に使わせる。"
    },
    {
      "id": "c1-g050",
      "name_ja": "名詞化・フォーマル構文：名詞中心文体",
      "pattern": "名詞化 / with構文 / apposition",
      "function_ja": "動作より概念を前面に出す",
      "prompt_rule": "動作より概念を前面に出すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「名詞化 / with構文 / apposition」を明確に使わせる。"
    },
    {
      "id": "c1-g051",
      "name_ja": "前置詞＋関係詞高度：by which",
      "pattern": "by/through/with/under + which/whom",
      "function_ja": "手段を表す",
      "prompt_rule": "手段を表すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「by/through/with/under + which/whom」を明確に使わせる。"
    },
    {
      "id": "c1-g052",
      "name_ja": "前置詞＋関係詞高度：through which",
      "pattern": "by/through/with/under + which/whom",
      "function_ja": "経路・手段",
      "prompt_rule": "経路・手段ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「by/through/with/under + which/whom」を明確に使わせる。"
    },
    {
      "id": "c1-g053",
      "name_ja": "前置詞＋関係詞高度：with whom",
      "pattern": "by/through/with/under + which/whom",
      "function_ja": "共同・関係",
      "prompt_rule": "共同・関係ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「by/through/with/under + which/whom」を明確に使わせる。"
    },
    {
      "id": "c1-g054",
      "name_ja": "前置詞＋関係詞高度：for whom",
      "pattern": "by/through/with/under + which/whom",
      "function_ja": "対象・利益",
      "prompt_rule": "対象・利益ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「by/through/with/under + which/whom」を明確に使わせる。"
    },
    {
      "id": "c1-g055",
      "name_ja": "前置詞＋関係詞高度：under which",
      "pattern": "by/through/with/under + which/whom",
      "function_ja": "条件・制度",
      "prompt_rule": "条件・制度ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「by/through/with/under + which/whom」を明確に使わせる。"
    },
    {
      "id": "c1-g056",
      "name_ja": "前置詞＋関係詞高度：in whose",
      "pattern": "by/through/with/under + which/whom",
      "function_ja": "所有 + 前置詞",
      "prompt_rule": "所有 + 前置詞ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「by/through/with/under + which/whom」を明確に使わせる。"
    },
    {
      "id": "c1-g057",
      "name_ja": "前置詞＋関係詞高度：at which point",
      "pattern": "by/through/with/under + which/whom",
      "function_ja": "その時点で",
      "prompt_rule": "その時点でことが自然に必要になる、短く実用的な文を作る。ターゲット構文「by/through/with/under + which/whom」を明確に使わせる。"
    },
    {
      "id": "c1-g058",
      "name_ja": "前置詞＋関係詞高度：in which case",
      "pattern": "by/through/with/under + which/whom",
      "function_ja": "その場合",
      "prompt_rule": "その場合ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「by/through/with/under + which/whom」を明確に使わせる。"
    },
    {
      "id": "c1-g059",
      "name_ja": "前置詞＋関係詞高度：to which extent",
      "pattern": "by/through/with/under + which/whom",
      "function_ja": "程度を示す",
      "prompt_rule": "程度を示すことが自然に必要になる、短く実用的な文を作る。ターゲット構文「by/through/with/under + which/whom」を明確に使わせる。"
    },
    {
      "id": "c1-g060",
      "name_ja": "前置詞＋関係詞高度：from which",
      "pattern": "by/through/with/under + which/whom",
      "function_ja": "起点・由来",
      "prompt_rule": "起点・由来ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「by/through/with/under + which/whom」を明確に使わせる。"
    },
    {
      "id": "c1-g061",
      "name_ja": "法助動詞・推量高度：ought to have",
      "pattern": "need/dare/ought to/would/should",
      "function_ja": "過去の義務・期待",
      "prompt_rule": "過去の義務・期待ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「need/dare/ought to/would/should」を明確に使わせる。"
    },
    {
      "id": "c1-g062",
      "name_ja": "法助動詞・推量高度：needn't have",
      "pattern": "need/dare/ought to/would/should",
      "function_ja": "不要だったが実行",
      "prompt_rule": "不要だったが実行ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「need/dare/ought to/would/should」を明確に使わせる。"
    },
    {
      "id": "c1-g063",
      "name_ja": "法助動詞・推量高度：didn't need to",
      "pattern": "need/dare/ought to/would/should",
      "function_ja": "不要で実行しなかった可能性",
      "prompt_rule": "不要で実行しなかった可能性ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「need/dare/ought to/would/should」を明確に使わせる。"
    },
    {
      "id": "c1-g064",
      "name_ja": "法助動詞・推量高度：dare not",
      "pattern": "need/dare/ought to/would/should",
      "function_ja": "あえて〜しない",
      "prompt_rule": "あえて〜しないことが自然に必要になる、短く実用的な文を作る。ターゲット構文「need/dare/ought to/would/should」を明確に使わせる。"
    },
    {
      "id": "c1-g065",
      "name_ja": "法助動詞・推量高度：would 過去の習慣",
      "pattern": "need/dare/ought to/would/should",
      "function_ja": "昔よく〜した",
      "prompt_rule": "昔よく〜したことが自然に必要になる、短く実用的な文を作る。ターゲット構文「need/dare/ought to/would/should」を明確に使わせる。"
    },
    {
      "id": "c1-g066",
      "name_ja": "法助動詞・推量高度：would 推量",
      "pattern": "need/dare/ought to/would/should",
      "function_ja": "控えめな推測",
      "prompt_rule": "控えめな推測ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「need/dare/ought to/would/should」を明確に使わせる。"
    },
    {
      "id": "c1-g067",
      "name_ja": "法助動詞・推量高度：should 驚き",
      "pattern": "need/dare/ought to/would/should",
      "function_ja": "Why should ...?",
      "prompt_rule": "Why should ...?ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「need/dare/ought to/would/should」を明確に使わせる。"
    },
    {
      "id": "c1-g068",
      "name_ja": "法助動詞・推量高度：should 提案節",
      "pattern": "need/dare/ought to/would/should",
      "function_ja": "It is essential that S should ...",
      "prompt_rule": "It is essential that S should ...ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「need/dare/ought to/would/should」を明確に使わせる。"
    },
    {
      "id": "c1-g069",
      "name_ja": "法助動詞・推量高度：may well",
      "pattern": "need/dare/ought to/would/should",
      "function_ja": "〜するのももっともだ",
      "prompt_rule": "〜するのももっともだことが自然に必要になる、短く実用的な文を作る。ターゲット構文「need/dare/ought to/would/should」を明確に使わせる。"
    },
    {
      "id": "c1-g070",
      "name_ja": "法助動詞・推量高度：might as well",
      "pattern": "need/dare/ought to/would/should",
      "function_ja": "〜した方がまし",
      "prompt_rule": "〜した方がましことが自然に必要になる、短く実用的な文を作る。ターゲット構文「need/dare/ought to/would/should」を明確に使わせる。"
    },
    {
      "id": "c1-g071",
      "name_ja": "談話接続・情報構造：given that",
      "pattern": "given that/provided that/insofar as/whereby",
      "function_ja": "〜を考えると",
      "prompt_rule": "〜を考えるとことが自然に必要になる、短く実用的な文を作る。ターゲット構文「given that/provided that/insofar as/whereby」を明確に使わせる。"
    },
    {
      "id": "c1-g072",
      "name_ja": "談話接続・情報構造：provided that",
      "pattern": "given that/provided that/insofar as/whereby",
      "function_ja": "〜という条件で",
      "prompt_rule": "〜という条件でことが自然に必要になる、短く実用的な文を作る。ターゲット構文「given that/provided that/insofar as/whereby」を明確に使わせる。"
    },
    {
      "id": "c1-g073",
      "name_ja": "談話接続・情報構造：assuming that",
      "pattern": "given that/provided that/insofar as/whereby",
      "function_ja": "〜と仮定すると",
      "prompt_rule": "〜と仮定するとことが自然に必要になる、短く実用的な文を作る。ターゲット構文「given that/provided that/insofar as/whereby」を明確に使わせる。"
    },
    {
      "id": "c1-g074",
      "name_ja": "談話接続・情報構造：insofar as",
      "pattern": "given that/provided that/insofar as/whereby",
      "function_ja": "〜する限りにおいて",
      "prompt_rule": "〜する限りにおいてことが自然に必要になる、短く実用的な文を作る。ターゲット構文「given that/provided that/insofar as/whereby」を明確に使わせる。"
    },
    {
      "id": "c1-g075",
      "name_ja": "談話接続・情報構造：whereby",
      "pattern": "given that/provided that/insofar as/whereby",
      "function_ja": "それによって",
      "prompt_rule": "それによってことが自然に必要になる、短く実用的な文を作る。ターゲット構文「given that/provided that/insofar as/whereby」を明確に使わせる。"
    },
    {
      "id": "c1-g076",
      "name_ja": "談話接続・情報構造：wherein",
      "pattern": "given that/provided that/insofar as/whereby",
      "function_ja": "その中で/その点で",
      "prompt_rule": "その中で/その点でことが自然に必要になる、短く実用的な文を作る。ターゲット構文「given that/provided that/insofar as/whereby」を明確に使わせる。"
    },
    {
      "id": "c1-g077",
      "name_ja": "談話接続・情報構造：hence",
      "pattern": "given that/provided that/insofar as/whereby",
      "function_ja": "それゆえ",
      "prompt_rule": "それゆえことが自然に必要になる、短く実用的な文を作る。ターゲット構文「given that/provided that/insofar as/whereby」を明確に使わせる。"
    },
    {
      "id": "c1-g078",
      "name_ja": "談話接続・情報構造：thereby",
      "pattern": "given that/provided that/insofar as/whereby",
      "function_ja": "それによって",
      "prompt_rule": "それによってことが自然に必要になる、短く実用的な文を作る。ターゲット構文「given that/provided that/insofar as/whereby」を明確に使わせる。"
    },
    {
      "id": "c1-g079",
      "name_ja": "談話接続・情報構造：nevertheless",
      "pattern": "given that/provided that/insofar as/whereby",
      "function_ja": "それにもかかわらず",
      "prompt_rule": "それにもかかわらずことが自然に必要になる、短く実用的な文を作る。ターゲット構文「given that/provided that/insofar as/whereby」を明確に使わせる。"
    },
    {
      "id": "c1-g080",
      "name_ja": "談話接続・情報構造：consequently",
      "pattern": "given that/provided that/insofar as/whereby",
      "function_ja": "その結果",
      "prompt_rule": "その結果ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「given that/provided that/insofar as/whereby」を明確に使わせる。"
    }
  ],
  "C2": [
    {
      "id": "c2-g001",
      "name_ja": "高度な省略・圧縮：if any",
      "pattern": "verbless clause / reduced clause / nominal style",
      "function_ja": "あるとしても",
      "prompt_rule": "あるとしてもことが自然に必要になる、短く実用的な文を作る。ターゲット構文「verbless clause / reduced clause / nominal style」を明確に使わせる。"
    },
    {
      "id": "c2-g002",
      "name_ja": "高度な省略・圧縮：if anything",
      "pattern": "verbless clause / reduced clause / nominal style",
      "function_ja": "どちらかといえば",
      "prompt_rule": "どちらかといえばことが自然に必要になる、短く実用的な文を作る。ターゲット構文「verbless clause / reduced clause / nominal style」を明確に使わせる。"
    },
    {
      "id": "c2-g003",
      "name_ja": "高度な省略・圧縮：if ever",
      "pattern": "verbless clause / reduced clause / nominal style",
      "function_ja": "あるとしても",
      "prompt_rule": "あるとしてもことが自然に必要になる、短く実用的な文を作る。ターゲット構文「verbless clause / reduced clause / nominal style」を明確に使わせる。"
    },
    {
      "id": "c2-g004",
      "name_ja": "高度な省略・圧縮：when in doubt",
      "pattern": "verbless clause / reduced clause / nominal style",
      "function_ja": "主語・be省略",
      "prompt_rule": "主語・be省略ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「verbless clause / reduced clause / nominal style」を明確に使わせる。"
    },
    {
      "id": "c2-g005",
      "name_ja": "高度な省略・圧縮：where appropriate",
      "pattern": "verbless clause / reduced clause / nominal style",
      "function_ja": "主語・be省略",
      "prompt_rule": "主語・be省略ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「verbless clause / reduced clause / nominal style」を明確に使わせる。"
    },
    {
      "id": "c2-g006",
      "name_ja": "高度な省略・圧縮：all things considered",
      "pattern": "verbless clause / reduced clause / nominal style",
      "function_ja": "独立分詞句",
      "prompt_rule": "独立分詞句ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「verbless clause / reduced clause / nominal style」を明確に使わせる。"
    },
    {
      "id": "c2-g007",
      "name_ja": "高度な省略・圧縮：weather permitting",
      "pattern": "verbless clause / reduced clause / nominal style",
      "function_ja": "独立分詞構文",
      "prompt_rule": "独立分詞構文ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「verbless clause / reduced clause / nominal style」を明確に使わせる。"
    },
    {
      "id": "c2-g008",
      "name_ja": "高度な省略・圧縮：that said",
      "pattern": "verbless clause / reduced clause / nominal style",
      "function_ja": "前文を受ける独立表現",
      "prompt_rule": "前文を受ける独立表現ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「verbless clause / reduced clause / nominal style」を明確に使わせる。"
    },
    {
      "id": "c2-g009",
      "name_ja": "高度な省略・圧縮：given the circumstances",
      "pattern": "verbless clause / reduced clause / nominal style",
      "function_ja": "節を名詞句へ圧縮",
      "prompt_rule": "節を名詞句へ圧縮ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「verbless clause / reduced clause / nominal style」を明確に使わせる。"
    },
    {
      "id": "c2-g010",
      "name_ja": "高度な省略・圧縮：名詞化による高密度文",
      "pattern": "verbless clause / reduced clause / nominal style",
      "function_ja": "複数動作を名詞中心で圧縮",
      "prompt_rule": "複数動作を名詞中心で圧縮ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「verbless clause / reduced clause / nominal style」を明確に使わせる。"
    },
    {
      "id": "c2-g011",
      "name_ja": "修辞的倒置・強調：What ... is ...",
      "pattern": "cleft / pseudo-cleft / fronting / inversion",
      "function_ja": "擬似分裂文",
      "prompt_rule": "擬似分裂文ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「cleft / pseudo-cleft / fronting / inversion」を明確に使わせる。"
    },
    {
      "id": "c2-g012",
      "name_ja": "修辞的倒置・強調：What ... does is ...",
      "pattern": "cleft / pseudo-cleft / fronting / inversion",
      "function_ja": "行為を焦点化",
      "prompt_rule": "行為を焦点化ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「cleft / pseudo-cleft / fronting / inversion」を明確に使わせる。"
    },
    {
      "id": "c2-g013",
      "name_ja": "修辞的倒置・強調：It is not until ... that",
      "pattern": "cleft / pseudo-cleft / fronting / inversion",
      "function_ja": "時点を強調",
      "prompt_rule": "時点を強調ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「cleft / pseudo-cleft / fronting / inversion」を明確に使わせる。"
    },
    {
      "id": "c2-g014",
      "name_ja": "修辞的倒置・強調：So + adj + be + S",
      "pattern": "cleft / pseudo-cleft / fronting / inversion",
      "function_ja": "形容詞を前置した倒置",
      "prompt_rule": "形容詞を前置した倒置ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「cleft / pseudo-cleft / fronting / inversion」を明確に使わせる。"
    },
    {
      "id": "c2-g015",
      "name_ja": "修辞的倒置・強調：Such + be + S",
      "pattern": "cleft / pseudo-cleft / fronting / inversion",
      "function_ja": "suchを前置した倒置",
      "prompt_rule": "suchを前置した倒置ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「cleft / pseudo-cleft / fronting / inversion」を明確に使わせる。"
    },
    {
      "id": "c2-g016",
      "name_ja": "修辞的倒置・強調：Gone are the days",
      "pattern": "cleft / pseudo-cleft / fronting / inversion",
      "function_ja": "補語前置",
      "prompt_rule": "補語前置ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「cleft / pseudo-cleft / fronting / inversion」を明確に使わせる。"
    },
    {
      "id": "c2-g017",
      "name_ja": "修辞的倒置・強調：At no point",
      "pattern": "cleft / pseudo-cleft / fronting / inversion",
      "function_ja": "否定語句前置",
      "prompt_rule": "否定語句前置ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「cleft / pseudo-cleft / fronting / inversion」を明確に使わせる。"
    },
    {
      "id": "c2-g018",
      "name_ja": "修辞的倒置・強調：Only by doing",
      "pattern": "cleft / pseudo-cleft / fronting / inversion",
      "function_ja": "手段を強調して倒置",
      "prompt_rule": "手段を強調して倒置ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「cleft / pseudo-cleft / fronting / inversion」を明確に使わせる。"
    },
    {
      "id": "c2-g019",
      "name_ja": "修辞的倒置・強調：Not for a moment",
      "pattern": "cleft / pseudo-cleft / fronting / inversion",
      "function_ja": "一瞬たりとも",
      "prompt_rule": "一瞬たりともことが自然に必要になる、短く実用的な文を作る。ターゲット構文「cleft / pseudo-cleft / fronting / inversion」を明確に使わせる。"
    },
    {
      "id": "c2-g020",
      "name_ja": "修辞的倒置・強調：fronted object",
      "pattern": "cleft / pseudo-cleft / fronting / inversion",
      "function_ja": "目的語前置による談話焦点",
      "prompt_rule": "目的語前置による談話焦点ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「cleft / pseudo-cleft / fronting / inversion」を明確に使わせる。"
    },
    {
      "id": "c2-g021",
      "name_ja": "複雑な従属・埋め込み：It seems that",
      "pattern": "nested clauses / extraposition / raising",
      "function_ja": "外置・非人称表現",
      "prompt_rule": "外置・非人称表現ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「nested clauses / extraposition / raising」を明確に使わせる。"
    },
    {
      "id": "c2-g022",
      "name_ja": "複雑な従属・埋め込み：S seems to have p.p.",
      "pattern": "nested clauses / extraposition / raising",
      "function_ja": "raising + 完了不定詞",
      "prompt_rule": "raising + 完了不定詞ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「nested clauses / extraposition / raising」を明確に使わせる。"
    },
    {
      "id": "c2-g023",
      "name_ja": "複雑な従属・埋め込み：It is believed that",
      "pattern": "nested clauses / extraposition / raising",
      "function_ja": "非人称受動",
      "prompt_rule": "非人称受動ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「nested clauses / extraposition / raising」を明確に使わせる。"
    },
    {
      "id": "c2-g024",
      "name_ja": "複雑な従属・埋め込み：S is believed to",
      "pattern": "nested clauses / extraposition / raising",
      "function_ja": "raising型受動",
      "prompt_rule": "raising型受動ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「nested clauses / extraposition / raising」を明確に使わせる。"
    },
    {
      "id": "c2-g025",
      "name_ja": "複雑な従属・埋め込み：what appears to be",
      "pattern": "nested clauses / extraposition / raising",
      "function_ja": "埋め込みを伴う名詞節",
      "prompt_rule": "埋め込みを伴う名詞節ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「nested clauses / extraposition / raising」を明確に使わせる。"
    },
    {
      "id": "c2-g026",
      "name_ja": "複雑な従属・埋め込み：the extent to which",
      "pattern": "nested clauses / extraposition / raising",
      "function_ja": "程度を関係節化",
      "prompt_rule": "程度を関係節化ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「nested clauses / extraposition / raising」を明確に使わせる。"
    },
    {
      "id": "c2-g027",
      "name_ja": "複雑な従属・埋め込み：the assumption on which",
      "pattern": "nested clauses / extraposition / raising",
      "function_ja": "抽象名詞＋前置詞関係詞",
      "prompt_rule": "抽象名詞＋前置詞関係詞ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「nested clauses / extraposition / raising」を明確に使わせる。"
    },
    {
      "id": "c2-g028",
      "name_ja": "複雑な従属・埋め込み：what with A and B",
      "pattern": "nested clauses / extraposition / raising",
      "function_ja": "複合的理由",
      "prompt_rule": "複合的理由ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「nested clauses / extraposition / raising」を明確に使わせる。"
    },
    {
      "id": "c2-g029",
      "name_ja": "複雑な従属・埋め込み：not so much A as B",
      "pattern": "nested clauses / extraposition / raising",
      "function_ja": "AというよりB",
      "prompt_rule": "AというよりBことが自然に必要になる、短く実用的な文を作る。ターゲット構文「nested clauses / extraposition / raising」を明確に使わせる。"
    },
    {
      "id": "c2-g030",
      "name_ja": "複雑な従属・埋め込み：the more ..., the more ...",
      "pattern": "nested clauses / extraposition / raising",
      "function_ja": "相関比較",
      "prompt_rule": "相関比較ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「nested clauses / extraposition / raising」を明確に使わせる。"
    },
    {
      "id": "c2-g031",
      "name_ja": "文体・レジスター：It would appear that",
      "pattern": "formal hedging / stance / concession",
      "function_ja": "控えめな判断",
      "prompt_rule": "控えめな判断ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「formal hedging / stance / concession」を明確に使わせる。"
    },
    {
      "id": "c2-g032",
      "name_ja": "文体・レジスター：There is reason to believe",
      "pattern": "formal hedging / stance / concession",
      "function_ja": "断定回避",
      "prompt_rule": "断定回避ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「formal hedging / stance / concession」を明確に使わせる。"
    },
    {
      "id": "c2-g033",
      "name_ja": "文体・レジスター：It is not unreasonable to",
      "pattern": "formal hedging / stance / concession",
      "function_ja": "二重否定的ヘッジ",
      "prompt_rule": "二重否定的ヘッジことが自然に必要になる、短く実用的な文を作る。ターゲット構文「formal hedging / stance / concession」を明確に使わせる。"
    },
    {
      "id": "c2-g034",
      "name_ja": "文体・レジスター：To the extent that",
      "pattern": "formal hedging / stance / concession",
      "function_ja": "限定的に述べる",
      "prompt_rule": "限定的に述べることが自然に必要になる、短く実用的な文を作る。ターゲット構文「formal hedging / stance / concession」を明確に使わせる。"
    },
    {
      "id": "c2-g035",
      "name_ja": "文体・レジスター：Be that as it may",
      "pattern": "formal hedging / stance / concession",
      "function_ja": "譲歩して話題転換",
      "prompt_rule": "譲歩して話題転換ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「formal hedging / stance / concession」を明確に使わせる。"
    },
    {
      "id": "c2-g036",
      "name_ja": "文体・レジスター：Suffice it to say",
      "pattern": "formal hedging / stance / concession",
      "function_ja": "要点のみ述べる",
      "prompt_rule": "要点のみ述べることが自然に必要になる、短く実用的な文を作る。ターゲット構文「formal hedging / stance / concession」を明確に使わせる。"
    },
    {
      "id": "c2-g037",
      "name_ja": "文体・レジスター：Needless to say",
      "pattern": "formal hedging / stance / concession",
      "function_ja": "言うまでもなく",
      "prompt_rule": "言うまでもなくことが自然に必要になる、短く実用的な文を作る。ターゲット構文「formal hedging / stance / concession」を明確に使わせる。"
    },
    {
      "id": "c2-g038",
      "name_ja": "文体・レジスター：Far be it from me to",
      "pattern": "formal hedging / stance / concession",
      "function_ja": "強い否定的立場",
      "prompt_rule": "強い否定的立場ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「formal hedging / stance / concession」を明確に使わせる。"
    },
    {
      "id": "c2-g039",
      "name_ja": "文体・レジスター：Not least because",
      "pattern": "formal hedging / stance / concession",
      "function_ja": "特に〜という理由で",
      "prompt_rule": "特に〜という理由でことが自然に必要になる、短く実用的な文を作る。ターゲット構文「formal hedging / stance / concession」を明確に使わせる。"
    },
    {
      "id": "c2-g040",
      "name_ja": "文体・レジスター：For want of a better word",
      "pattern": "formal hedging / stance / concession",
      "function_ja": "適切な語がないので",
      "prompt_rule": "適切な語がないのでことが自然に必要になる、短く実用的な文を作る。ターゲット構文「formal hedging / stance / concession」を明確に使わせる。"
    },
    {
      "id": "c2-g041",
      "name_ja": "意味の微差構文：was to have p.p.",
      "pattern": "aspect / modality / counterfactual nuance",
      "function_ja": "実現しなかった予定",
      "prompt_rule": "実現しなかった予定ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「aspect / modality / counterfactual nuance」を明確に使わせる。"
    },
    {
      "id": "c2-g042",
      "name_ja": "意味の微差構文：was supposed to have p.p.",
      "pattern": "aspect / modality / counterfactual nuance",
      "function_ja": "過去の期待と不履行",
      "prompt_rule": "過去の期待と不履行ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「aspect / modality / counterfactual nuance」を明確に使わせる。"
    },
    {
      "id": "c2-g043",
      "name_ja": "意味の微差構文：would have been V-ing",
      "pattern": "aspect / modality / counterfactual nuance",
      "function_ja": "仮定的な過去進行",
      "prompt_rule": "仮定的な過去進行ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「aspect / modality / counterfactual nuance」を明確に使わせる。"
    },
    {
      "id": "c2-g044",
      "name_ja": "意味の微差構文：might well have p.p.",
      "pattern": "aspect / modality / counterfactual nuance",
      "function_ja": "十分あり得た過去",
      "prompt_rule": "十分あり得た過去ことが自然に必要になる、短く実用的な文を作る。ターゲット構文「aspect / modality / counterfactual nuance」を明確に使わせる。"
    },
    {
      "id": "c2-g045",
      "name_ja": "意味の微差構文：cannot but do",
      "pattern": "aspect / modality / counterfactual nuance",
      "function_ja": "〜せざるを得ない",
      "prompt_rule": "〜せざるを得ないことが自然に必要になる、短く実用的な文を作る。ターゲット構文「aspect / modality / counterfactual nuance」を明確に使わせる。"
    },
    {
      "id": "c2-g046",
      "name_ja": "意味の微差構文：cannot help but do",
      "pattern": "aspect / modality / counterfactual nuance",
      "function_ja": "〜せずにはいられない",
      "prompt_rule": "〜せずにはいられないことが自然に必要になる、短く実用的な文を作る。ターゲット構文「aspect / modality / counterfactual nuance」を明確に使わせる。"
    },
    {
      "id": "c2-g047",
      "name_ja": "意味の微差構文：have yet to do",
      "pattern": "aspect / modality / counterfactual nuance",
      "function_ja": "まだ〜していない",
      "prompt_rule": "まだ〜していないことが自然に必要になる、短く実用的な文を作る。ターゲット構文「aspect / modality / counterfactual nuance」を明確に使わせる。"
    },
    {
      "id": "c2-g048",
      "name_ja": "意味の微差構文：be yet to do",
      "pattern": "aspect / modality / counterfactual nuance",
      "function_ja": "今後〜することになっている",
      "prompt_rule": "今後〜することになっていることが自然に必要になる、短く実用的な文を作る。ターゲット構文「aspect / modality / counterfactual nuance」を明確に使わせる。"
    },
    {
      "id": "c2-g049",
      "name_ja": "意味の微差構文：not until later did",
      "pattern": "aspect / modality / counterfactual nuance",
      "function_ja": "後になって初めて",
      "prompt_rule": "後になって初めてことが自然に必要になる、短く実用的な文を作る。ターゲット構文「aspect / modality / counterfactual nuance」を明確に使わせる。"
    },
    {
      "id": "c2-g050",
      "name_ja": "意味の微差構文：would sooner ... than ...",
      "pattern": "aspect / modality / counterfactual nuance",
      "function_ja": "むしろ〜したい",
      "prompt_rule": "むしろ〜したいことが自然に必要になる、短く実用的な文を作る。ターゲット構文「aspect / modality / counterfactual nuance」を明確に使わせる。"
    }
  ]
};

app.post("/api/writing", requireKey, async(req,res)=>{
  try{
    const level = String(req.body.level || "B1");
    const topic = String(req.body.topic || "Daily conversation");
    const count = Math.max(3, Math.min(10, Number(req.body.count) || 5));
    const mode = req.body.mode === "en-ja" ? "en-ja" : "ja-en";
    const recentGrammarIds = Array.isArray(req.body.recentGrammarIds)
      ? req.body.recentGrammarIds.map(x=>String(x||"").trim()).filter(Boolean).slice(-500)
      : [];
    const weakFocus = req.body.weakFocus===true;
    const weakGrammarIds = Array.isArray(req.body.weakGrammarIds)
      ? req.body.weakGrammarIds.map(x=>String(x||"").trim()).filter(Boolean).slice(0,100)
      : [];

    const pool = Array.isArray(WRITING_GRAMMAR_POOLS[level])
      ? WRITING_GRAMMAR_POOLS[level]
      : WRITING_GRAMMAR_POOLS.B1;

    const seenSet = new Set(recentGrammarIds);
    const cooldownSet = new Set(recentGrammarIds.slice(-30));

    // 苦手対策ONでは、過去に間違えた文法を最優先。
    // 足りない分だけ通常の「未出題優先」ロジックで補う。
    const weakIdSet=new Set(weakGrammarIds);
    let weakTargets=weakFocus
      ? pool.filter(g=>weakIdSet.has(g.id))
      : [];

    // weakGrammarIds はクライアント側で誤答回数順なので、その順序を維持。
    if(weakFocus){
      const order=new Map(weakGrammarIds.map((id,i)=>[id,i]));
      weakTargets.sort((a,b)=>(order.get(a.id)??9999)-(order.get(b.id)??9999));
      weakTargets=weakTargets.slice(0,count);
    }

    const selectedWeakIds=new Set(weakTargets.map(g=>g.id));
    let normalCandidates = pool.filter(g=>!selectedWeakIds.has(g.id) && !seenSet.has(g.id));
    if(normalCandidates.length < count-weakTargets.length){
      normalCandidates = [
        ...normalCandidates,
        ...pool.filter(g=>
          !selectedWeakIds.has(g.id) &&
          seenSet.has(g.id) &&
          !cooldownSet.has(g.id)
        )
      ];
    }

    for(let i=normalCandidates.length-1;i>0;i--){
      const j=Math.floor(Math.random()*(i+1));
      [normalCandidates[i],normalCandidates[j]]=[normalCandidates[j],normalCandidates[i]];
    }

    const targets=[
      ...weakTargets,
      ...normalCandidates.slice(0,count-weakTargets.length)
    ];
    if(targets.length<count){
      throw new Error(`利用できる文法プールが不足しています。${targets.length}/${count}項目`);
    }

    const directionRule = mode === "ja-en"
      ? `Create JAPANESE source sentences that the learner translates into English.
The reference English answer MUST naturally use the assigned grammar target.`
      : `Create ENGLISH source sentences that the learner translates into Japanese.
The English source itself MUST naturally use the assigned grammar target.`;

    const targetText=targets.map((g,i)=>`
${i+1}. grammar_id: ${g.id}
   name_ja: ${g.name_ja}
   pattern: ${g.pattern}
   function_ja: ${g.function_ja}
   prompt_rule: ${g.prompt_rule}`).join("\n");

    const prompt=`Create exactly ${count} translation exercises for a Japanese learner.
CEFR level: ${level}
Topic: ${topic}
Direction: ${mode}

The server has ALREADY selected the grammar targets.
Do NOT replace, merge, skip, or reorder them.
Create exactly ONE exercise for EACH target, in the SAME ORDER.

GRAMMAR TARGETS:
${targetText}

${directionRule}

Requirements:
- The target grammar must be meaningfully necessary or strongly natural for the sentence, not merely incidental.
- Keep the sentence short, practical, and CEFR ${level}-appropriate.
- Avoid literary or artificially complicated examples.
- Make the situations varied.
- Avoid proper nouns unless necessary.
- reference_answer is one natural model translation.
- explanation_ja should explain why the target grammar is appropriate in this item.
- key_points: 1 to 3 short Japanese learning points.

Return ONLY JSON:
{"questions":[
  {
    "grammar_id":"exact assigned id",
    "source_text":"...",
    "reference_answer":"...",
    "explanation_ja":"...",
    "key_points":["..."]
  }
]}
No markdown.`;

    let data,lastError;
    for(let attempt=0;attempt<3;attempt++){
      try{
        data=await generateJson(prompt);
        if(!data || !Array.isArray(data.questions) || data.questions.length!==count){
          throw new Error("問題数が一致しません。");
        }
        for(let i=0;i<count;i++){
          const q=data.questions[i];
          const g=targets[i];
          if(!q?.source_text || !q?.reference_answer) throw new Error("翻訳問題に不足があります。");
          if(String(q.grammar_id||"")!==g.id) throw new Error("文法ターゲットの対応が崩れています。");
        }
        break;
      }catch(e){
        data=null;
        lastError=e;
      }
    }
    if(!data) throw lastError || new Error("文法指定問題の生成に失敗しました。");

    const questions=data.questions.map((q,i)=>({
      source_text:String(q.source_text||""),
      reference_answer:String(q.reference_answer||""),
      explanation_ja:String(q.explanation_ja||""),
      key_points:Array.isArray(q.key_points)?q.key_points.slice(0,3).map(x=>String(x)):[],
      grammar_id:targets[i].id,
      grammar_name_ja:targets[i].name_ja,
      grammar_pattern:targets[i].pattern,
      grammar_function_ja:targets[i].function_ja
    }));

    res.json({
      questions,
      grammar_pool_info:{
        level,
        pool_size:pool.length,
        unseen_remaining:Math.max(0,pool.filter(g=>!seenSet.has(g.id)).length-count)
      }
    });
  }catch(e){
    console.error(e);
    res.status(500).json({error:e.message || "翻訳問題の作成に失敗しました。"});
  }
});

app.post("/api/writing-check", requireKey, async(req,res)=>{
  try{
    const level = String(req.body.level || "B1");
    const mode = req.body.mode === "en-ja" ? "en-ja" : "ja-en";
    const sourceText = String(req.body.source_text || "").trim();
    const reference = String(req.body.reference_answer || "").trim();
    const grammarName = String(req.body.grammar_name_ja || "").trim();
    const grammarPattern = String(req.body.grammar_pattern || "").trim();
    const userAnswer = String(req.body.user_answer || "").trim();
    if(!sourceText || !userAnswer) return res.status(400).json({error:"問題文または回答がありません。"});

    const direction = mode === "ja-en"
      ? "The source is Japanese and the learner must translate it into English."
      : "The source is English and the learner must translate it into Japanese.";

    const gradingRules = mode === "ja-en"
      ? `- Judge whether the English accurately conveys the Japanese meaning.
- Do NOT require an exact match to the reference answer.
- Accept different English vocabulary, word order, contractions, and natural paraphrases when meaning is preserved.
- Minor punctuation/capitalization mistakes should not make an otherwise correct answer wrong.
- At lower CEFR levels, accept simple but grammatically acceptable English.
- Because this exercise has an assigned target grammar, check whether the learner uses that grammar correctly when it is necessary for the intended meaning.
- A meaningful grammar error that changes or obscures the intended meaning should be incorrect.`
      : `- Judge whether the Japanese accurately conveys the English meaning.
- Do NOT require an exact match to the reference Japanese translation.
- Accept natural Japanese paraphrases and omitted subjects when natural in Japanese.
- Accept different wording when the core meaning is preserved.
- Do not penalize differences in politeness level unless they materially change the communicative intent.
- Minor kana/kanji/spacing variation should not make an otherwise correct answer wrong.
- A meaningful error in negation, subject/object relationship, tense/time, modality, quantity, condition, or core vocabulary meaning should be incorrect.`;

    const prompt = `You are grading a translation by a Japanese learner.
Target CEFR level: ${level}
${direction}

Source text:
${sourceText}

One reference answer:
${reference}

Target grammar:
${grammarName || "(not specified)"}
Pattern:
${grammarPattern || "(not specified)"}

Learner answer:
${userAnswer}

${gradingRules}

Return ONLY JSON:
{
  "correct": true,
  "feedback_ja": "日本語で簡潔なフィードバック",
  "reference_answer": "a natural correct answer in the target language",
  "natural_answer": "a natural corrected version of the learner answer in the target language",
  "points": ["短い学習ポイント"]
}
No markdown.`;

    const data = await generateJson(prompt);
    res.json({
      correct:Boolean(data.correct),
      feedback_ja:String(data.feedback_ja || ""),
      reference_answer:String(data.reference_answer || reference),
      natural_answer:String(data.natural_answer || ""),
      points:Array.isArray(data.points) ? data.points.slice(0,3) : []
    });
  }catch(e){
    console.error(e);
    res.status(500).json({error:e.message || "翻訳の判定に失敗しました。"});
  }
});

app.post("/api/reading",requireKey,async(req,res)=>{try{const level=String(req.body.level||"B1"),topic=String(req.body.topic||"Daily conversation"),length=String(req.body.length||"medium"),count=Math.max(3,Math.min(5,Number(req.body.count)||4)),words=length==="short"?"90-130":length==="medium"?"160-230":"280-380";const p=`Create ONE English reading comprehension exercise for a Japanese learner. CEFR ${level}. Topic ${topic}. Passage about ${words} words. Return ONLY JSON {"passage":"...","translation":"...","questions":[{"question":"...","options":["A","B","C","D"],"answer_index":0,"explanation_ja":"..."}],"key_vocabulary":[{"word":"...","meaning_ja":"..."}]}. Exactly ${count} questions, 4 English options each, mix main idea/detail/vocabulary/inference, 4-8 key vocabulary, no markdown.`;const d=await generateJson(p);validateQuestions(d.questions,count);res.json(d);}catch(e){console.error(e);res.status(500).json({error:e.message||"リーディング問題の作成に失敗しました。"});}});


app.post("/api/dictionary",requireKey,async(req,res)=>{try{
  const query=String(req.body.query||"").trim();
  if(!query) return res.status(400).json({error:"検索する語・フレーズを入力してください。"});

  const isJapanese=/[\u3040-\u30ff\u3400-\u9fff]/u.test(query);
  const direction=isJapanese?"ja-en":"en-ja";

  const prompt=direction==="ja-en"
    ? `You are a practical Japanese-English dictionary for a Japanese learner.
The user entered Japanese:
${query}

Give useful English translation(s).
Return ONLY JSON:
{
  "direction":"ja-en",
  "headword":"the original Japanese query",
  "translation":"the best/main English translation",
  "part_of_speech":"品詞を日本語で簡潔に。判定困難なら空文字",
  "alternatives":["other natural English translations, up to 5"],
  "note_ja":"短い日本語のニュアンス・使い分け説明",
  "example_en":"one natural English example sentence using the main translation",
  "example_ja":"その例文の自然な日本語訳",
  "english_for_audio":"the English word/phrase that should be pronounced"
}

Rules:
- If the Japanese query has multiple common senses, put the most generally useful translation first and list major alternatives.
- For verbs/adjectives, prefer dictionary/base forms where appropriate.
- Do not invent an English phrase that is unnatural.
- no markdown.`
    : `You are a practical English-Japanese dictionary for a Japanese learner.
The user entered English:
${query}

Give useful Japanese translation(s).
Return ONLY JSON:
{
  "direction":"en-ja",
  "headword":"the original English query",
  "translation":"the best/main Japanese translation",
  "part_of_speech":"品詞を日本語で簡潔に。複数ある場合は主要なもの",
  "alternatives":["other common Japanese meanings, up to 5"],
  "note_ja":"短い日本語のニュアンス・使い分け説明",
  "example_en":"one natural English example sentence using the query",
  "example_ja":"その例文の自然な日本語訳",
  "english_for_audio":"the original English query"
}

Rules:
- Judge the English expression itself, not one hidden context.
- If it has multiple common dictionary meanings, include the important ones in alternatives.
- Explain phrasal verbs, prepositional combinations, and idioms as complete expressions.
- If the query appears misspelled, do not silently replace it; mention likely intended spelling in note_ja and translate the likely intended word only when highly confident.
- no markdown.`;

  const d=await generateJson(prompt);
  res.json({
    direction:direction,
    headword:String(d.headword||query),
    translation:String(d.translation||""),
    part_of_speech:String(d.part_of_speech||""),
    alternatives:Array.isArray(d.alternatives)?d.alternatives.slice(0,5).map(x=>String(x)):[],
    note_ja:String(d.note_ja||""),
    example_en:String(d.example_en||""),
    example_ja:String(d.example_ja||""),
    english_for_audio:String(d.english_for_audio||(direction==="en-ja"?query:d.translation||""))
  });
}catch(e){
  console.error(e);
  res.status(500).json({error:e.message||"辞書検索に失敗しました。"});
}});


const toeicGenerateJson = createToeicGenerator({
  apiKey: OPENAI_API_KEY,
  configuredModel: process.env.TOEIC_MODEL,
  fetchImpl: fetch,
  parseJson,
  outputText,
});
// TOEIC Part 5: independent semantic/grammar review after generation.
// Conservative: reject anything ambiguous or unnatural; never auto-correct a flawed question.
async function validateToeicPart5(questions){
  const items=questions.map((q,i)=>({
    id:i, sentence:String(q.question||""), options:q.options,
    proposed_correct_index:q.answer_index,
    proposed_explanation_ja:String(q.explanation_ja||""),
    proposed_translation_ja:String(q.translation_ja||"")
  }));
  const prompt=`You are a strict independent editor of TOEIC-style Part 5 questions. Review each item independently; do not trust the proposed answer or explanation.
For each question, substitute EACH of the four options into the blank and check grammar, natural usage, collocations, semantics, and plausible business contexts.
REJECT if the proposed answer is ungrammatical, if another option is also grammatical and natural in a reasonable interpretation, if context is insufficient to choose one unique answer, or if wording is awkward. Be especially strict about conjunctions vs prepositions (because vs because of, although vs despite, while vs during), verb agreement, and tense.
For valid items, provide a Japanese translation of the entire sentence with the proposed correct option inserted, plus a concise Japanese explanation of why it alone is correct and why the distractors fail. Never silently repair or alter the sentence/options. If uncertain, reject.
Return JSON ONLY: {"reviews":[{"id":0,"valid":true,"explanation_ja":"...","translation_ja":"..."}]} with exactly one review per item.
ITEMS: ${JSON.stringify(items)}`;
  const review=await toeicGenerateJson(prompt,null);
  if(!Array.isArray(review.reviews)||review.reviews.length!==items.length)throw Error("検証結果が不完全です。");
  const seen=new Set();
  return review.reviews.map((r,i)=>{
    if(r.id!==i||seen.has(r.id))throw Error("検証結果の対応が不正です。");
    seen.add(r.id);
    return {valid:r.valid===true,explanation_ja:String(r.explanation_ja||""),translation_ja:String(r.translation_ja||"")};
  });
}
// Independent editorial review for Parts 1–4 and 6–7.
// Review each item separately and regenerate only rejected questions when possible.
function toeicQuestionShape(q,part){
  const count=part===2?3:4;
  return q && typeof q.question==='string' && q.question.trim().length>0 &&
    Array.isArray(q.options) && q.options.length===count &&
    q.options.every(x=>typeof x==='string' && x.trim()) &&
    new Set(q.options.map(x=>x.trim().toLowerCase())).size===count &&
    Number.isInteger(Number(q.answer_index)) && Number(q.answer_index)>=0 && Number(q.answer_index)<count;
}
// Part 6: substitute the proposed answer into the actual numbered blank.
function toeicPart6CompletedText(passage, question, answer){
  const text=String(passage||'');
  const m=String(question||'').match(/\[(\d+)\]/);
  if(!m)return null;
  const n=m[1];
  const token=new RegExp('\\['+n+'\\]\\s*_{3,}');
  if(!token.test(text))return null;
  return text.replace(token,String(answer||'').trim());
}
function toeicPart6BasicCheck(doc,q){
  const answer=String(q.options?.[Number(q.answer_index)]||'').trim();
  const passage=String(doc.passage||'');
  const completed=toeicPart6CompletedText(passage,q.question,answer);
  if(!completed)return {valid:false,reason:'The numbered blank could not be located in the passage.'};
  const ref=String(q.question||'').match(/\[(\d+)\]/);
  const before=passage.slice(0,passage.search(new RegExp('\\['+ref[1]+'\\]\\s*_{3,}')));
  const after=passage.slice(before.length).replace(new RegExp('^\\['+ref[1]+'\\]\\s*_{3,}'),'');
  const sentenceInsertion=/which sentence|insert|complete sentence|文を挿入/i.test(String(q.question||'')) || /[.!?]$/.test(answer);
  if(sentenceInsertion){
    // A complete sentence must occupy its own blank, not be attached to a clause.
    if(before.trim() && !/[.!?:]\s*$/.test(before.trim()))return {valid:false,reason:'Sentence insertion begins inside an existing sentence.'};
    if(after.trim() && !/^[A-Z"“\n\r]/.test(after.trim()))return {valid:false,reason:'Sentence insertion is followed by an incomplete sentence fragment.'};
    const clean=answer.replace(/[^a-z0-9]+/gi,' ').trim().toLowerCase();
    const context=after.slice(0,240).replace(/[^a-z0-9]+/gi,' ').trim().toLowerCase();
    if(clean.length>22 && context.includes(clean))return {valid:false,reason:'Inserted sentence duplicates nearby passage text.'};
  }
  return {valid:true,completed};
}
async function reviewToeicOtherPart(part,doc,photo){
  const source={part,heading:doc.heading||'',passage:doc.passage||'',audio_script:doc.audio_script||''};
  const reviews=[];
  for(let i=0;i<doc.questions.length;i++){
    const q=doc.questions[i];
    if(part===6){
      const structural=toeicPart6BasicCheck(doc,q);
      if(!structural.valid){reviews.push({valid:false,reason:structural.reason,explanation_ja:''});continue;}
    }
    const instructions=part===1?'Verify the proposed correct photo description is visibly supported by the attached photo, and every distractor is demonstrably false or unsupported. Do not invent unseen details.':
      part===2?'Check the spoken question-response relationship: only one response must be conversationally appropriate, including indirect replies. Reject plausible alternative replies.':
      part===3||part===4?'Check the answer is supported by the AUDIO SCRIPT, including inference and speaker intent; other options must not also be supported. Cite an exact short supporting quote from the script.':
      part===6?'For the numbered blank, substitute EVERY option into the FULL original passage and inspect the completed passage. Reject if the correct option creates a fragment, repeated clause, duplicate meaning, punctuation errors, or an unnatural transition. For sentence-insertion items the blank must occupy a full sentence position, not the beginning or middle of an existing sentence. Confirm exactly one choice works. Base the explanation on written context, never an audio script. Cite supporting text.':
      'Check the answer is directly supported or safely inferred from the passage, not outside knowledge. Cite an exact short supporting quote. Reject ambiguous alternatives.';
    const prompt=`Independent TOEIC-style editorial verification. You are NOT the question writer. Review only ONE item. ${instructions}
Check grammatical correctness, natural language, one unambiguous best answer, consistency with the supplied stimulus, and Japanese explanation. If uncertain reject. Never silently change options or the answer.
SOURCE: ${JSON.stringify(source)}
${part===6?'COMPLETED PASSAGE WITH PROPOSED CORRECT ANSWER: '+toeicPart6CompletedText(doc.passage,q.question,q.options[q.answer_index]):''}
ITEM: ${JSON.stringify({question:q.question,options:q.options,answer_index:q.answer_index,explanation_ja:q.explanation_ja})}
Return JSON only: {"valid":true,"reason":"brief reason for rejection if invalid","evidence":"exact short support quote or description of visible evidence","explanation_ja":"accurate concise Japanese explanation"}.`;
    const r=await toeicGenerateJson(prompt,part===1?photo:null);
    reviews.push({valid:r.valid===true && typeof r.explanation_ja==='string' && r.explanation_ja.trim().length>0 &&
      (part===1||part===2||typeof r.evidence==='string'&&r.evidence.trim().length>0),
      reason:String(r.reason||''),explanation_ja:String(r.explanation_ja||'')});
  }
  return reviews;
}
async function regenerateToeicItem(part,doc,index,photo){
  const old=doc.questions[index];
  const prompt=`Replace ONLY this failed TOEIC-style Part ${part} question. Keep the source material (passage/audio_script/photo) unchanged and do not rewrite it. Create one new question that has exactly ${part===2?3:4} unique options and exactly one best answer. For Part 6, target the SAME numbered blank as the failed question. Do NOT duplicate adjacent text. For sentence insertion, ensure the blank is an entire sentence slot; if the existing passage makes a valid insertion impossible, return {"unrepairable":true} instead of forcing an answer. For Part 1 the answer must be visibly true of the supplied photo. For Part 2 the question should be a natural spoken prompt with one appropriate reply. For Parts 3,4,7 the answer must be directly supported by the source. Provide a Japanese explanation. Avoid the failed question and its ambiguity.
SOURCE: ${JSON.stringify({passage:doc.passage||'',audio_script:doc.audio_script||'',heading:doc.heading||''})}
FAILED ITEM: ${JSON.stringify(old)}
Return JSON only: {"question":"...","options":["..."],"answer_index":0,"explanation_ja":"..."}.`;
  return toeicGenerateJson(prompt,part===1?photo:null);
}
async function validateAndRepairToeicOtherPart(part,doc,photo){
  if(!doc.questions.every(q=>toeicQuestionShape(q,part)))throw Error(`Part ${part}の選択肢形式が不正です。`);
  if([3,4].includes(part) && !String(doc.audio_script||'').trim())throw Error('音声原稿がありません。');
  if([6,7].includes(part) && !String(doc.passage||'').trim())throw Error('読解本文がありません。');
  // Per-item retries: do not discard good questions when one fails.
  for(let round=0;round<3;round++){
    const reviews=await reviewToeicOtherPart(part,doc,photo);
    const bad=[];
    reviews.forEach((r,i)=>{
      if(r.valid)doc.questions[i].explanation_ja=r.explanation_ja;
      else bad.push(i);
    });
    if(!bad.length)return doc;
    if(round===2)throw Error(`Part ${part}の事後検証で${bad.length}問が不合格でした。`);
    for(const i of bad){
      try{
        const replacement=await regenerateToeicItem(part,doc,i,photo);
        if(toeicQuestionShape(replacement,part) && (part!==6 || toeicPart6BasicCheck(doc,replacement).valid))doc.questions[i]=replacement;
      }catch(e){console.warn(`TOEIC Part ${part} item ${i+1} repair failed:`,e.message);}
    }
  }
  return doc;
}

function toeicPart5StructureValid(q){
  if(!q||typeof q.question!=="string"||(q.question.match(/_____/g)||[]).length!==1)return false;
  if(!Array.isArray(q.options)||q.options.length!==4||q.options.some(x=>typeof x!=="string"||!x.trim()))return false;
  if(new Set(q.options.map(x=>x.trim().toLowerCase())).size!==4)return false;
  const n=Number(q.answer_index);
  return Number.isInteger(n)&&n>=0&&n<4&&q.question.length<500;
}

const TOEIC_PART5_SKILLS=[
  "word form: noun/adjective/adverb/verb", "verb tense and time expressions", "subject-verb agreement", "active/passive voice", "prepositions and collocations", "conjunctions versus prepositions", "relative clauses and pronouns", "modals and infinitives", "gerunds versus infinitives", "comparatives and superlatives", "business vocabulary in context", "participles and modifiers", "conditional constructions", "determiners and quantifiers", "phrasal verbs and fixed expressions", "parallel structure and coordination"
];
const TOEIC_PART5_SCENES=["recruitment and staffing","shipping and logistics","customer support","product launches","financial reports","office maintenance","travel arrangements","training sessions","contracts and purchasing","marketing campaigns","IT support","event planning","manufacturing","retail sales","health and safety","supplier communications"];
function toeicPart5Plan(recent=[]){
  const past=new Set(recent.map(x=>String(x||'').toLowerCase()));
  const pool=TOEIC_PART5_SKILLS.map((skill,i)=>({skill,scene:TOEIC_PART5_SCENES[(i*7+3)%TOEIC_PART5_SCENES.length]}));
  for(let i=pool.length-1;i>0;i--){const k=Math.floor(Math.random()*(i+1));[pool[i],pool[k]]=[pool[k],pool[i]];}
  const selected=[];
  for(const p of pool){if(selected.length===4)break;if(!past.has(p.skill.toLowerCase()))selected.push(p);}
  for(const p of pool){if(selected.length===4)break;if(!selected.some(x=>x.skill===p.skill))selected.push(p);}
  return selected;
}
app.post("/api/toeic",requireKey,async(req,res)=>{
  try{
    const part=Number(req.body.part);
    if(!Number.isInteger(part)||part<1||part>7)return res.status(400).json({error:"Partを選択してください。"});
    const specs={1:"Photo description, one question with 4 English descriptions",2:"Question-response, one question and 3 English response options",3:"Two-speaker dialogue, 3 comprehension questions",4:"Short announcement or talk, 3 comprehension questions",5:"Four independent sentence completion questions with _____",6:"One email/notice with four numbered blanks [1] to [4], four corresponding questions",7:"Reading passage with four comprehension questions"};
    const count=[0,1,1,3,3,4,4,4][part];
    const photo=String(req.body.photo||"");
    if(part===1 && (!/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(photo)||photo.length>4100000))return res.status(400).json({error:"3MB以下の写真を選択してください。"});
    const recentPart5Skills=Array.isArray(req.body.recentPart5Skills)?req.body.recentPart5Skills.slice(-24):[];
    const part5Plan=part===5?toeicPart5Plan(recentPart5Skills):[];
    const part5PlanRules=part===5?`MANDATORY DIVERSITY PLAN: Write question 1-4 in exactly this order, one question per distinct skill and scene. Do not repeat the same sentence template or grammatical target. For each question return skill matching its assigned skill verbatim.\n${part5Plan.map((p,i)=>`${i+1}. skill: ${p.skill}; business scene: ${p.scene}`).join('\n')}\nRecent prompts to avoid: ${JSON.stringify(Array.isArray(req.body.recentPart5Prompts)?req.body.recentPart5Prompts.slice(-16):[])}\n`:"";
    const part5Rules=part===5?`PART 5 STRICT QUALITY RULES:
- Every blank has EXACTLY ONE grammatically correct, natural answer in context.
- Test all four substitutions yourself. Do not create questions where two options could work.
- Do not confuse conjunctions with prepositions: because requires a clause, because of takes a noun phrase; although takes a clause, despite takes a noun phrase; during takes a noun phrase, while usually takes a clause.
- The completed sentence must be idiomatic workplace English and the explanation must identify the exact grammar or vocabulary distinction.
- Include translation_ja for the COMPLETE sentence with the correct answer inserted.
- Avoid ambiguous time references and incomplete context.`:"";
    const prompt=`Create ORIGINAL TOEIC L&R-style practice (not ETS official). Part ${part}: ${specs[part]}. CEFR ${String(req.body.level||"B1")}; topic ${String(req.body.topic||"Random")}. Exactly ${count} questions. Part 2: exactly 3 answer options; other parts: 4. Output JSON only with heading, passage, audio_script, questions. Each question: {"question":"English question","options":["English choice"],"answer_index":0,"skill":"For Part 5, the assigned grammar skill verbatim","explanation_ja":"日本語の簡潔な解説","translation_ja":"Part 5のみ、正答を補った完成英文の自然な日本語訳"}. For Parts 1-4 audio_script contains the English speech; for Parts 5-7 passage contains reading text as needed. For Part 5 each question must contain _____. For Part 6 include numbered blanks in passage. Part 6 MUST have exactly one numbered placeholder [1] _____ through [4] _____ per question; each question must reference its matching number. If an option is a complete sentence, place the placeholder as a STANDALONE sentence between other complete sentences (never [3] _____, refreshments ...). Never repeat the same proposition in the answer and surrounding passage. Mentally insert each proposed correct answer into the full passage and ensure grammatical, non-redundant text. Part 6 explanations must refer to the written passage, not audio. All correct answers must be supported by the stimulus. ${part5PlanRules} ${part5Rules} No markdown.`;
    let d,last;
    for(let attempt=0;attempt<(part===5?4:3);attempt++){
      try{
        d=await toeicGenerateJson(prompt,part===1?photo:null);
        if(!Array.isArray(d.questions)||d.questions.length!==count)throw Error("生成された問題数が一致しません。");
        if(part===5){
          if(!d.questions.every(toeicPart5StructureValid))throw Error("Part 5の問題形式が不適切です。");
          // Skill metadata is assigned by the server; missing AI-generated skill must not invalidate an otherwise good question.
          d.questions.forEach((q,i)=>{q.skill=part5Plan[i].skill;});
          const normalized=d.questions.map(q=>q.question.toLowerCase().replace(/[^a-z ]/g," ").trim());
          if(new Set(normalized).size!==normalized.length)throw Error("類似問題が重複しています。");
          const reviews=await validateToeicPart5(d.questions);
          if(reviews.some(r=>!r.valid||!r.explanation_ja.trim()||!r.translation_ja.trim())){
            throw Error("Part 5に文法的な誤り・複数正解・不自然な英文が検出されました。");
          }
          d.questions.forEach((q,i)=>{
            q.explanation_ja=reviews[i].explanation_ja;
            q.translation_ja=reviews[i].translation_ja;
          });
        }
        if(part!==5){
          d=await validateAndRepairToeicOtherPart(part,d,part===1?photo:null);
        }
        for(const q of d.questions){
          const len=part===2?3:4;
          q.answer_index=Number(q.answer_index);
          if(!Array.isArray(q.options)||q.options.length!==len||!Number.isInteger(q.answer_index)||q.answer_index<0||q.answer_index>=len)throw Error("選択肢の形式が不正です。");
          const entries=q.options.map((value,i)=>({value,correct:i===q.answer_index}));
          for(let i=entries.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[entries[i],entries[j]]=[entries[j],entries[i]];}
          q.options=entries.map(x=>String(x.value));q.answer_index=entries.findIndex(x=>x.correct);
        }
        break;
      }catch(e){last=e;d=null;console.warn(`TOEIC Part ${part} attempt ${attempt+1} failed:`,e.message);}
    }
    if(!d)throw last||Error("問題生成に失敗しました。");
    if(part===1)d.audio_script=d.questions[0].options.map((x,i)=>`${String.fromCharCode(65+i)}. ${x}`).join(". ");
    res.json({part,part5_skills:part===5?part5Plan.map(p=>p.skill):[],heading:String(d.heading||`Part ${part}`),passage:String(d.passage||""),audio_script:String(d.audio_script||""),questions:d.questions});
  }catch(e){console.error("TOEIC generation error",e);res.status(500).json({error:`TOEIC問題生成エラー: ${e.message||"不明なエラー"}`});}
});
const synthesizeSpeech = createSpeechSynthesizer({
  apiKey: OPENAI_API_KEY,
  WebSocket,
});
app.post("/api/speech", requireKey, async (req, res) => {
  const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
  if (!text) return res.status(400).json({ error: "読み上げる英文がありません。" });
  if (text.length > 6000) return res.status(400).json({ error: "読み上げる英文が長すぎます。" });
  const controller = new AbortController();
  const abort = () => controller.abort();
  res.once("close", abort);
  try {
    const wav = await synthesizeSpeech(text, { signal: controller.signal });
    if (!res.destroyed) res.type("audio/wav").send(wav);
  } catch (error) {
    if (controller.signal.aborted || res.destroyed) return;
    console.error("Speech synthesis failed:", error.message);
    const timedOut = error.code === "SPEECH_TIMEOUT";
    res.status(timedOut ? 504 : 502).json({
      error: timedOut ? "音声生成が時間内に完了しませんでした。" : "音声生成に失敗しました。",
    });
  } finally {
    res.off("close", abort);
  }
});

app.post("/api/listening-translation-check",requireKey,async(req,res)=>{try{
  const sentence=String(req.body.sentence||"").trim();
  const referenceTranslation=String(req.body.referenceTranslation||"").trim();
  const answer=String(req.body.answer||"").trim();
  if(!sentence||!answer) return res.status(400).json({error:"英文と回答が必要です。"});
  const prompt=`You are grading a Japanese learner's translation of an English listening sentence.
Judge SEMANTIC UNDERSTANDING, not literal wording.
English: ${sentence}
Reference Japanese translation: ${referenceTranslation}
Learner's Japanese answer: ${answer}

Rules:
- Accept natural paraphrases and different Japanese wording if the core meaning is preserved.
- Do NOT require word-for-word correspondence with the reference translation.
- Minor omissions that do not change the essential message may still be correct.
- Mark incorrect when there is a meaningful misunderstanding, reversal, missing key fact, wrong subject/object, tense/time, quantity, condition, negation, or communicative intent.
Return ONLY JSON:
{"correct":true,"summary":"short Japanese result","feedback":"Japanese feedback in 2-4 concise sentences","focus":["short Japanese point 1","short Japanese point 2"]}
No markdown.`;
  const data=await generateJson(prompt);
  res.json({
    correct:!!data.correct,
    summary:String(data.summary||""),
    feedback:String(data.feedback||""),
    focus:Array.isArray(data.focus)?data.focus.slice(0,3).map(x=>String(x)):[]
  });
}catch(e){console.error(e);res.status(500).json({error:e.message||"日本語訳の判定に失敗しました。"});}});

app.post("/api/explain",requireKey,async(req,res)=>{try{const sentence=String(req.body.sentence||""),answer=String(req.body.answer||"");const p=`You are an English listening coach for a Japanese learner. Correct English: ${sentence}. Learner's dictation: ${answer}. Return ONLY JSON {"feedback":"Japanese feedback in 3-5 concise sentences","focus":["short Japanese focus point 1","short Japanese focus point 2"]}. Explain what was correct/missed, likely listening causes such as linking/weak forms/reductions/rhythm, and one practice tip. No markdown.`;res.json(await generateJson(p));}catch(e){console.error(e);res.status(500).json({error:e.message||"解説生成に失敗しました。"});}});

if (require.main === module) {
  app.listen(PORT,"0.0.0.0",()=>console.log(`English Trainer running on port ${PORT}`));
}
module.exports = app;
