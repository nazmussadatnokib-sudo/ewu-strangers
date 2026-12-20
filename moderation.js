/*
 * Automatic moderation for EWU Strangers.
 * moderate(text) returns null when the text is fine, otherwise
 * { type: 'abuse' | 'number' | 'social', level, hours, reason }
 *
 * Abuse levels:  1 = mild slang (3 hours)  2 = strong abuse (4 hours)  3 = severe abuse (24 hours)
 * Phone/ID numbers and social media links/IDs are always 24 hours.
 * Edit the word lists below to add or remove words.
 */

const HOURS = { 1: 3, 2: 4, 3: 24 };

const L1 = `shala shalar shalay shalaa sala salar kutta kuttar kuttari kukur kukurer gadha gadhar ullu ullur
idiot idiots moron loser losers jerk dumbass jackass crap stfu`;

const L2 = `harami haramkhor haramjada haramzada haramjadi haramzadi shuor shuar shuorer shuyor suor suorer shuorerbaccha
bal baal baler baaler gand gaand gandu gaandu gandmara bhosdi bhosda bhosdike bhosdika lund lauda loda chutiya chutia chutiye bhoda voda
fuck fucking fucked fucker fucks fck fuk fuc shit shitty shite bullshit bitch bitches bastard asshole ass dick dickhead pussy retard retarded wanker twat cock`;

const L3 = `madarchod madarchud madarchoda modarchod maderchod bokachoda bokachuda bocachoda bokachod khanki khankir khankirpola khankirchele
magi maagi magir magirpola magirchele chod chodo chodi chodna chodon chodbo chodbi chodish chodis chode choda chodachudi chodnar
chudo chudbo chudbi chudish chudis chude chudachudi chudmarani chudir chudirbhai randi randir raand
bhenchod behenchod benchod bhenchodh motherfucker motherfuckers cunt cunts nigger niggers nigga niggas faggot faggots whore whores slut sluts`;

// Bangla script: whole words only (so words like চোদ্দ "fourteen" or বালিশ "pillow" are safe)
const BN1 = `কুত্তা কুত্তার কুকুর কুকুরের গাধা গাধার`;
const BN2 = `হারামি হারামজাদা হারামজাদি হারামজাদী শুয়োর শুয়োরের বাল বালের বালে গান্ডু গাণ্ডু চুতিয়া ভোদা`;
const BN3 = `মাদারচোদ মাদারচোদা বোকাচোদা বোকাচুদা খানকি খানকী খাংকি খানকির খানকিরপোলা মাগি মাগী মাগির
চুদি চুদবো চুদবি চুদে চুদিস চুদির চুদমারানি চোদা চোদনা চোদন চোদি চোদবো বেশ্যা বেশ্যার রান্ডি`;

const LEVEL = new Map();
for (const [list, lvl] of [[L1, 1], [L2, 2], [L3, 3], [BN1, 1], [BN2, 2], [BN3, 3]]) {
  for (const w of list.split(/\s+/).filter(Boolean)) LEVEL.set(w, lvl);
}

// Long roots that are safe to look for even when letters are separated by symbols ("m a d a r c h o d")
const SQUASHED = ['motherfucker', 'madarchod', 'madarchud', 'bokachoda', 'bokachuda', 'bhenchod', 'behenchod', 'khankirpola', 'magirpola', 'chudmarani'];

const LEET = { '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '@': 'a', '$': 's' };
const BN_DIGITS = '০১২৩৪৫৬৭৮৯';

function normalize(text) {
  return String(text)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u200b-\u200f\u2060\ufeff]/g, '')
    .replace(/[০-৯]/g, d => String(BN_DIGITS.indexOf(d)));
}

function tokens(t) {
  const raw = t.split(/[\s.,;:!?"'`()\[\]{}<>\/\\|~^=+\-\u2013\u2014_]+/).filter(Boolean);
  const out = [];
  let run = [];
  const flush = () => { if (run.length >= 3) out.push(run.join('')); else out.push(...run); run = []; };
  for (const w of raw) {
    if (w.length === 1 && /[a-z0-9@$*#]/.test(w)) run.push(w);
    else { flush(); out.push(w); }
  }
  flush();
  return out;
}

function variants(tok) {
  const set = new Set();
  const add = w => {
    if (!w) return;
    set.add(w);
    set.add(w.replace(/(.)\1{2,}/g, '$1'));
    set.add(w.replace(/(.)\1{2,}/g, '$1$1'));
  };
  add(tok);
  if (/[a-z]/.test(tok)) add(tok.replace(/[0134578@$]/g, c => LEET[c]).replace(/[*#]/g, ''));
  return set;
}

function findAbuse(t) {
  let worst = 0;
  for (const tok of tokens(t)) {
    for (const v of variants(tok)) {
      const lvl = LEVEL.get(v);
      if (lvl && lvl > worst) worst = lvl;
    }
  }
  if (worst < 3) {
    const plain = t.replace(/[^a-z]/g, '');
    const leet = t.replace(/[0134578@$]/g, c => LEET[c]).replace(/[^a-z]/g, '');
    for (const root of SQUASHED) {
      if (plain.includes(root) || leet.includes(root)) { worst = 3; break; }
    }
  }
  return worst;
}

const NUM_WORDS = '(?:zero|one|two|three|four|five|six|seven|eight|nine)';

function findNumber(t) {
  // Bangladeshi mobile numbers, with or without +88 and with spaces/dashes inside
  if (/(?:\+?\s*88)?[\s\-.]*0?1[3-9](?:[\s\-.]?\d){8}/.test(t)) return true;
  // any long run of digits (phone or ID numbers), separators allowed
  if (/\d(?:[\s\-.()]?\d){9,}/.test(t)) return true;
  // numbers spelled out in English: "zero one seven one ..."
  if (new RegExp(`\\b${NUM_WORDS}(?:[\\s,.-]+${NUM_WORDS}){6,}\\b`).test(t)) return true;
  return false;
}

const PLAT = '(?:insta|instagram|ig|fb|facebook|whats\\s?app|wa|telegram|tg|imo|snapchat|snap|tiktok|messenger|discord|twitter|youtube)';
const SOCIAL_RES = [
  /(?:https?:\/\/|www\.)/,                                                              // links
  /\b[a-z0-9-]{2,}\.(?:com|net|org|me|io|link|bd|co|gg|app|xyz|info|ly|to|tv|in|edu|gle|am)\b/, // domains
  /\bdot\s*(?:com|net|org|me)\b/,                                                       // "dot com"
  /[a-z0-9._%+-]+@[a-z0-9.-]+/,                                                         // e-mail
  /(?:^|\s)@[a-z0-9_.]{3,}/,                                                            // @handle
  new RegExp(`\\b${PLAT}\\b\\s*(?:id|user\\s?name|user|link|no|number)?\\s*[:=@\\-]\\s*[a-z0-9_.]{3,}`),   // fb: rahim
  new RegExp(`\\b${PLAT}\\b\\s*(?:id|user\\s?name|user|link|no|number)?\\s*is\\s+[a-z0-9_.]*[0-9_.][a-z0-9_.]*`), // insta is rahim_99
  new RegExp(`\\b${PLAT}\\b\\s*(?:id|user\\s?name|user|link)\\s+[a-z0-9_.]*[0-9_.][a-z0-9_.]*`),             // insta id rahim99
];

function findSocial(t) {
  return SOCIAL_RES.some(re => re.test(t));
}

function moderate(text) {
  const t = normalize(text);
  if (findSocial(t)) return { type: 'social', level: 3, hours: 24, reason: 'Sharing a social media link or ID' };
  if (findNumber(t)) return { type: 'number', level: 3, hours: 24, reason: 'Sharing a phone or ID number' };
  const lvl = findAbuse(t);
  if (lvl) return { type: 'abuse', level: lvl, hours: HOURS[lvl], reason: 'Abusive language' };
  return null;
}

module.exports = { moderate, HOURS };
