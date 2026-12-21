"use strict";

/* Reads one bank alert (an SMS, or the subject and text of an email) and works out what
   happened: money in or out, how much, who, which day.

   parseBankMessage(text, { now, maxAgeDays }) returns null when the text is not a finished
   transaction (an OTP, an offer, a reminder, a failed payment, a balance note), otherwise:

     { type: "income" | "expense", p: paise, party, ref, account, method, date, sure, verb, area }

   "sure" is true when the text clearly comes from a bank, card or UPI app. Automatic tracking
   only trusts those; pasting a message by hand accepts the rest too. "area" is the part of the
   text around the amount, which is what the category is guessed from.

   No lookbehind in any pattern: older iPhones cannot load a script that uses it. */

// Raise this when the reading below gets better. The app then reads the alerts behind the
// entries it added earlier once more, so they improve too.
const BANK_PARSER_VERSION = 2;

const BANK_MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

const BANK_AMOUNT = /(^|[^a-z0-9])(rs\.?|inr|₹|rupees)\s*\.?\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/gi;
const BANK_VERBS = /\b(debited|deducted|withdrawn|credited|deposited|spent|paid|sent|purchase[ds]?|transferred|money transfer|payment of|received|refund(?:ed)?|reversed|reversal|cashback|debit|credit|dr|cr)\b/gi;
const BANK_OUT = ["debited", "deducted", "withdrawn", "spent", "paid", "sent", "purchase", "purchased", "purchases", "transferred", "money transfer", "payment of", "debit", "dr"];
const BANK_STRONG = ["debited", "deducted", "withdrawn", "credited", "deposited"];

const BANK_OTP_WORD = /\b(otp|one[\s-]?time\s+(?:password|passcode|pin)|verification code|security code)\b/i;
const BANK_OTP_CODE = /\b\d{4,8}\s+(?:is|as)\s+(?:your|the)?\s*(?:otp|one[\s-]?time)|\b(?:otp|one[\s-]?time\s+password)\b\s*(?:is|:|-|=)?\s*\d{4,8}\b/i;
// What a bank itself says. "Paid", "payment of", "refund" also appear in shop receipts.
const BANK_FIRM = ["debited", "deducted", "withdrawn", "credited", "deposited", "spent", "sent", "received", "debit", "credit", "dr", "cr"];

// Words that can follow "to", "from", "by" or "at" but are never a person or a shop.
const BANK_NOT_A_NAME = /^(your|you|ur|my|the|a|an|this|that|self|a\/?c|ac|acct|account|bank|card|upi|vpa|neft|imps|rtgs|nach|ecs|atm|linked|mobile|wallet|transfer|cash|cheque|chq|rs|inr|block|call|report|dispute|know|avoid|stop|check|view|sms|us|customer|beneficiary|clearing|credit|debit|date|be|any|avail|available|balance|bal|total|contact|towards|ending|no|number)\b/i;
// Where a name ends.
const BANK_NAME_END = /\s+(?:on|via|ref|refno|upi|using|thru|through|from|avl|avail|bal|balance|not\s+you|if\s+not|is|was|has|have|dated|for|towards|w\.?e\.?f|sms|call|by|info|txn|trf|transaction|and|a\/c|ac|acct|account|at|in|with|to|credited|debited)\b|\.\s|\.$|[;,(\n:]|\s-\s?|\s{2,}/i;

// Is the amount that follows this text a balance, a limit or an amount due, not money that moved?
// "Avl Bal Rs", "Available Balance on 20-DEC-2026 14:05:11 is INR", "(including ... Limit) is INR".
function bankIsBalance(before) {
  const re = /(^|[^a-z])(bal\b|balance|avl|avail(?:able)?\b|limit|outstanding|due\b)/gi;
  let m, end = -1;
  while ((m = re.exec(before))) end = m.index + m[0].length;
  if (end < 0) return false;
  const tail = before.slice(end);
  if (tail.length > 70 || /\.\s|[;!?\n]/.test(tail)) return false;            // another sentence came in between
  return !/\b(debited|credited|deducted|withdrawn|deposited|spent|paid|sent|received)\b/i.test(tail);
}

function bankTitleCase(s) {
  if (/[a-z]/.test(s) && /[A-Z]/.test(s)) return s; // already mixed case: leave it
  return s.toLowerCase().replace(/(^|[\s.&'-])([a-z])/g, (m, a, b) => a + b.toUpperCase());
}

function bankCleanName(raw) {
  if (!raw) return "";
  let s = String(raw).replace(/\s+/g, " ").trim();
  s = s.replace(/^(?:mr|mrs|ms|m\/s|shri|smt)\.?\s+/i, "");
  const end = s.search(BANK_NAME_END);
  if (end >= 0) s = s.slice(0, end);
  s = s.replace(/[\s.\-\/*#_]+$/g, "").replace(/^[\s.\-\/*#_]+/g, "");
  if (s.length < 2 || s.length > 40) return "";
  if (!/[a-z]/i.test(s)) return "";                       // digits or symbols only
  if (/x{2,}\d|\*+\d|\d{6,}/i.test(s)) return "";         // an account or phone number
  if (BANK_NOT_A_NAME.test(s)) return "";
  if (/^(on|via|ref|refno|using|thru|through|from|at|in|with|for|is|was|has|have|not|if|and|dated|txn|info|by|to|of)\b/i.test(s)) return "";
  return s.indexOf("@") >= 0 ? s.toLowerCase() : bankTitleCase(s);
}

// First usable name after any of the given lead-in words, looking only inside `area`.
function bankNameAfter(area, leadIn) {
  const re = new RegExp("\\b(?:" + leadIn + ")\\s+(.{2,48})", "gi");
  let m;
  while ((m = re.exec(area))) {
    const name = bankCleanName(m[1]);
    if (name) return name;
    re.lastIndex = m.index + 2; // try the next lead-in word, even one inside this capture
  }
  return "";
}

function bankFindDate(text) {
  const valid = (y, m, d) => {
    if (y < 100) y += 2000;
    if (y < 2000 || y > 2099 || m < 1 || m > 12 || d < 1 || d > new Date(y, m, 0).getDate()) return null;
    return y + "-" + String(m).padStart(2, "0") + "-" + String(d).padStart(2, "0");
  };
  let m = /(^|[^\d])(\d{4})-(\d{2})-(\d{2})(?!\d)/.exec(text);
  if (m) { const r = valid(+m[2], +m[3], +m[4]); if (r) return r; }
  m = /(^|[^\d])(\d{1,2})[-\/ ]?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[-\/ ,']*(\d{4}|\d{2})(?!\d)/i.exec(text);
  if (m) { const r = valid(+m[4], BANK_MONTHS[m[3].toLowerCase()], +m[2]); if (r) return r; }
  m = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})(?!\d)/i.exec(text);
  if (m) { const r = valid(+m[3], BANK_MONTHS[m[1].toLowerCase()], +m[2]); if (r) return r; }
  m = /(^|[^\d])(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4}|\d{2})(?!\d)/.exec(text);
  if (m) { const r = valid(+m[4], +m[3], +m[2]); if (r) return r; } // day first, as Indian banks write it
  return null;
}

function bankIso(d) {
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

function parseBankMessage(input, opts) {
  opts = opts || {};
  const now = opts.now instanceof Date && !isNaN(opts.now) ? opts.now : new Date();
  const maxAgeDays = typeof opts.maxAgeDays === "number" ? opts.maxAgeDays : 60;
  const text = String(input || "").replace(/[ ​]/g, " ").replace(/[ \t]+/g, " ").trim();
  if (text.length < 12) return null;

  // 1. Every amount in the text. Balances and limits are not the amount that moved.
  const amounts = [];
  let m;
  BANK_AMOUNT.lastIndex = 0;
  while ((m = BANK_AMOUNT.exec(text))) {
    const start = m.index + m[1].length;
    const isBalance = bankIsBalance(text.slice(Math.max(0, start - 90), start));
    const p = Math.round(parseFloat(m[3].replace(/,/g, "")) * 100);
    if (isFinite(p) && p > 0 && p < 1e12) amounts.push({ at: start, end: m.index + m[0].length, p, isBalance });
  }
  const moved = amounts.filter((a) => !a.isBalance);
  const near = (at, before, after) => moved.some((a) => (a.end <= at ? at - a.end <= before : a.at - at <= after));

  // 2. The first word that says money moved decides the direction.
  let verb = null;
  BANK_VERBS.lastIndex = 0;
  while ((m = BANK_VERBS.exec(text))) {
    const word = m[1].toLowerCase();
    const after = text.slice(m.index + word.length, m.index + word.length + 24);
    if ((word === "debit" || word === "credit") && /^\s*(card|limit|score|note|voucher|facility)/i.test(after)) continue;
    if (word === "dr" || word === "cr") {
      if (!near(m.index, 6, 18)) continue;               // "Rs.300.00 Dr." yes, "Dr. Sharma" no
    } else if (BANK_STRONG.indexOf(word) < 0) {
      if (!near(m.index, 60, 44)) continue;              // "sent", "paid", "received" need an amount beside them
    }
    verb = { at: m.index, word };
    break;
  }
  if (!verb && moved.length && /\bcard\b/i.test(text) && !/\b(refund|refunded|reversal|reversed|cashback|credited)\b/i.test(text)) {
    // Card emails that never say "spent": "Thank you for using your Credit Card ending 4321 for
    // Rs 1,299.00 at AMAZON", "Your Credit Card XX1234 has been used for a transaction of
    // INR 1,299.00", "Transaction Amount: INR 1,299".
    const use = /\busing\s+(?:your\s+)?[^.]{0,60}?\bcard\b|\bcard\b[^.]{0,50}?\bused\s+for\b|\btransaction\s+amount\b/i.exec(text);
    if (use) verb = { at: use.index, word: "spent" };
  }
  if (!verb) return null;

  // 3. The amount that moved: the one nearest that word.
  let amount = null;
  for (const a of moved) {
    const gap = a.end <= verb.at ? verb.at - a.end : Math.abs(a.at - verb.at);
    if (!amount || gap < amount.gap) amount = { p: a.p, at: a.at, gap };
  }
  if (!amount) {
    // "debited by 250.0": some banks leave out "Rs".
    const bare = /(debited|credited|withdrawn|deposited)\s+(?:by|for|with|of)\s+([0-9][0-9,]*(?:\.[0-9]{1,2})?)/i.exec(text);
    if (bare) {
      const p = Math.round(parseFloat(bare[2].replace(/,/g, "")) * 100);
      if (isFinite(p) && p > 0 && p < 1e12) amount = { p, at: bare.index, gap: 0 };
    }
  }
  if (!amount) return null;

  // 4. Things that look like a transaction but are not one.
  const from = Math.max(0, Math.min(verb.at, amount.at) - 130);
  const to = Math.max(verb.at, amount.at) + 170;
  const area = text.slice(from, to);
  const isStrong = BANK_STRONG.indexOf(verb.word) >= 0;
  if (/(will|would|shall|to|may|can)\s+be\s+$/i.test(text.slice(Math.max(0, verb.at - 12), verb.at))) return null;   // "will be debited"
  if (/\b(is due|are due|due on|due date|due by|payment due|overdue|upcoming|reminder|has requested|requested (rs|inr|₹|money|payment|a payment)|collect request|pay now)\b/i.test(area)) return null;
  if (/\b(failed|failure|declined|unsuccessful|not successful|could not be|couldn't be|was not processed|not been processed|rejected|cancelled|canceled|insufficient)\b/i.test(area)) return null;
  if (/\b(pre-?approved|apply now|eligible|offers?|congratulations|lucky|limited period|click here|personal loan|instant loan|get (a|an|up ?to|upto|instant|rs|inr|₹|flat)\b)/i.test(area)) return null;
  // A one-time password message leads with the code ("OTP for payment of Rs 500 is 123456").
  // A real alert only warns about OTPs at the end ("Never share your OTP"), after the verb.
  const otpAt = text.search(BANK_OTP_WORD);
  if (otpAt >= 0 && (otpAt < verb.at || BANK_OTP_CODE.test(text))) return null;
  // Paying a credit card bill moves money between your own accounts.
  if (/credit\s*card/i.test(area) && !/\b(refund|refunded|reversal|reversed|cashback)\b/i.test(area) && /(payment|amount)[^.]{0,70}\b(received|credited)\b|\b(received|credited)\b[^.]{0,50}credit\s*card/i.test(area)) return null;

  const type = BANK_OUT.indexOf(verb.word) >= 0 ? "expense" : "income";

  // 5. Who it went to or came from.
  const tail = text.slice(verb.at, verb.at + 240);
  let party = "";
  const upiPath = /upi[\/-](?:[a-z0-9]{2,4}[\/-])?\d{6,}[\/-]\s*([a-z][^\/\n]{1,44})/i.exec(text);
  const wire = /\b(?:neft|imps|rtgs)\s*(?:cr|dr)?\s*[-\/]\s*[a-z0-9]{6,}\s*[-\/]\s*([a-z][^-\/\n]{1,44})/i.exec(text);
  if (type === "expense") {
    const vpa = /\bto(?:\s*:\s*|\s+)(?:vpa\s+)?([a-z0-9._-]{2,}@[a-z0-9]{2,})[ \t]*\(?[ \t]*([a-z][a-z .&'-]{1,40})?/i.exec(tail);
    if (vpa) party = bankCleanName(vpa[2]) || vpa[1].toLowerCase();
    if (!party && upiPath) party = bankCleanName(upiPath[1]);
    if (!party && wire) party = bankCleanName(wire[1]);
    if (!party) { const other = /;\s*([^;.]{2,44}?)\s+credited\b/i.exec(tail); if (other) party = bankCleanName(other[1]); }
    if (!party && /^(spent|purchase|purchased|purchases|withdrawn)$/.test(verb.word)) party = bankNameAfter(tail, "at");
    if (!party) party = bankNameAfter(tail, "trf to|transfer to|transferred to|paid to|sent to|payment to|cr\\.? to|credited to|to");
    if (!party) party = bankNameAfter(tail, "at");
  } else {
    const vpa = /\b(?:from|by)(?:\s*:\s*|\s+)(?:vpa\s+)?([a-z0-9._-]{2,}@[a-z0-9]{2,})[ \t]*\(?[ \t]*([a-z][a-z .&'-]{1,40})?/i.exec(area);
    if (vpa) party = bankCleanName(vpa[2]) || vpa[1].toLowerCase();
    if (!party && wire) party = bankCleanName(wire[1]);
    if (!party && upiPath) party = bankCleanName(upiPath[1]);
    if (!party) party = bankNameAfter(tail, "transfer from|received from|from|sender|remitter|payer|by");
  }

  if (!party) {
    const info = /\b(?:info|merchant(?:\s+name)?|remarks|narration)\s*[:\-]\s*([^\n.]{2,44})/i.exec(text.slice(verb.at));
    if (info) party = bankCleanName(info[1]);
  }

  // 6. Reference number, account, how it was paid.
  let ref = "";
  m = /\b(?:upi\s*ref(?:erence)?(?:\s*(?:no|number|id))?|ref(?:erence)?\s*(?:no|number|id)?|refno|rrn|utr|txn\s*(?:id|no|#)|transaction\s*(?:id|no|number|reference(?:\s*number)?))\s*(?:is)?\s*[:.\-#]?\s*([a-z]{0,6}\d[a-z0-9]{5,21})\b/i.exec(text);
  if (m) ref = m[1].toUpperCase();
  if (!ref) { m = /\bupi\s*[:\/-]\s*(?:[a-z0-9]{2,4}[\/-])?(\d{9,14})\b/i.exec(text); if (m) ref = m[1]; }
  let account = "";
  m = /\b(?:a\/c|ac|acct|account|card)\b\.?(?:\s*(?:no\.?|number|ending(?:\s+(?:in|with))?))?\s*[:\-]?\s*[x*.\s]{0,12}(\d{3,6})\b/i.exec(text);
  if (m) account = m[1].slice(-4);
  let method = "";
  if (/\batm\b/i.test(area)) method = "ATM";
  else if (/\b(upi|vpa)\b|@[a-z]{2,}/i.test(area)) method = "UPI";
  else if (/\bneft\b/i.test(area)) method = "NEFT";
  else if (/\bimps\b/i.test(area)) method = "IMPS";
  else if (/\brtgs\b/i.test(area)) method = "RTGS";
  else if (/\bcard\b/i.test(area)) method = "Card";
  else if (/\b(cheque|chq)\b/i.test(area)) method = "Cheque";
  if (method === "ATM" && (!party || /^atm$/i.test(party))) party = "ATM cash";

  // 7. The day. Trust the date written in the message only when it is a believable recent day.
  const todayIso = bankIso(now);
  let date = bankFindDate(area) || todayIso;
  const oldest = new Date(now.getTime() - maxAgeDays * 86400000);
  const newest = new Date(now.getTime() + 86400000);
  if (date < bankIso(oldest) || date > bankIso(newest)) date = todayIso;

  const sure = /(a\/c|\bac\b|acct|account|\bcard\b|\bupi\b|\bvpa\b|neft|imps|rtgs|wallet|\bbank\b|\batm\b)/i.test(area) || /\byou\s+(have\s+)?(paid|received|sent)\b/i.test(area);

  return { type, p: amount.p, party, ref, account, method, date, sure, verb: verb.word, area };
}

// Should automatic tracking add this by itself? An SMS only has to look like a bank's.
// Email is held to more, because shops send receipts and refund notices by email too, and
// the bank's own alert for the same payment would then count it twice.
function bankTrust(r, src) {
  if (!r || !r.sure) return false;
  if (src !== "email") return true;
  if (BANK_FIRM.indexOf(r.verb) >= 0) return !!(r.account || r.ref || r.method === "UPI");
  return r.verb === "paid" && r.method === "UPI" && !!r.ref;
}

// A first guess at the category, from the words in the message. Easy to change afterwards.
function guessBankCategory(type, text, party) {
  const t = (String(text || "") + " " + String(party || "")).toLowerCase();
  const has = (re) => re.test(t);
  if (type === "income") {
    if (has(/\b(salary|payroll|stipend|wages)\b/)) return "Salary";
    if (has(/\b(refund|refunded|reversal|reversed|cashback)\b/)) return "Refund";
    if (has(/\b(interest|int\.?\s*(paid|cr|credit)|dividend)\b/)) return "Interest";
    return "Received";
  }
  if (has(/\b(zomato|swiggy|restaurant|cafe|domino|pizza|kfc|mcdonald|burger|dhaba|bakery|eatery|biryani|food|tea|chai|juice|sweets?)\b/)) return "Food";
  if (has(/\b(bigbasket|big basket|blinkit|zepto|instamart|grofers|dmart|d-mart|kirana|grocer(y|ies)|supermarket|provision|vegetables?|milk|dairy)\b/)) return "Groceries";
  if (has(/\b(uber|ola|rapido|irctc|metro|petrol|fuel|hpcl|bpcl|iocl|indian oil|fastag|redbus|parking|toll|auto|cab|taxi)\b/)) return "Transport";
  if (has(/\b(electricity|recharge|airtel|jio|vodafone|bsnl|broadband|dth|tata play|gas|water bill|bill ?pay|bbps|insurance|lic|postpaid|prepaid)\b/)) return "Bills";
  if (has(/\b(pharmacy|chemist|medical|medicals|hospital|clinic|apollo|1mg|pharmeasy|netmeds|diagnostic|lab|doctor)\b/)) return "Health";
  if (has(/\b(netflix|hotstar|prime video|spotify|bookmyshow|pvr|inox|movie|cinema|game|gaming)\b/)) return "Fun";
  if (has(/\b(school|college|tuition|course|udemy|byju|fees?|exam)\b/)) return "Education";
  if (has(/\b(makemytrip|goibibo|airline|indigo|air india|vistara|hotel|oyo|yatra|cleartrip)\b/)) return "Travel";
  if (has(/\b(emi|loan|bajaj fin|nach|ecs)\b/)) return "EMI";
  if (has(/\brent\b/)) return "Rent";
  if (has(/\b(amazon|flipkart|myntra|ajio|meesho|nykaa|mall|store|stores|retail|mart|shop|shopping)\b/)) return "Shopping";
  if (has(/\batm\b|cash withdrawal/)) return "Cash";
  return "Transfer";
}

// A short note for the entry: "To Rahul Kumar · UPI".
function bankNote(r) {
  const who = r.party ? (r.party === "ATM cash" ? r.party : (r.type === "income" ? "From " : "To ") + r.party) : "";
  const how = r.method && r.party !== "ATM cash" ? r.method : "";
  return [who, how].filter(Boolean).join(" · ") || "Bank alert";
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { parseBankMessage, guessBankCategory, bankNote, bankTrust, BANK_PARSER_VERSION };
}
