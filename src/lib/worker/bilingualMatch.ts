/**
 * Pure isomorphic bilingual (Arabic <-> English) normalization, phonetic matching,
 * and relative date-range parsing for the MFT Worker portal.
 */

const ARABIC_INDIC_DIGIT_MAP: Record<string, string> = {
  "٠": "0",
  "١": "1",
  "٢": "2",
  "٣": "3",
  "٤": "4",
  "٥": "5",
  "٦": "6",
  "٧": "7",
  "٨": "8",
  "٩": "9",
  "۰": "0",
  "۱": "1",
  "۲": "2",
  "۳": "3",
  "۴": "4",
  "۵": "5",
  "۶": "6",
  "۷": "7",
  "۸": "8",
  "۹": "9",
};

const ARABIC_NUMBER_WORDS: Record<string, number> = {
  واحد: 1,
  يومين: 2,
  اتنين: 2,
  اثنين: 2,
  تلات: 3,
  تلاته: 3,
  ثلاث: 3,
  ثلاثه: 3,
  اربع: 4,
  اربعه: 4,
  خمس: 5,
  خمسه: 5,
  ست: 6,
  سته: 6,
  سبع: 7,
  سبعه: 7,
  تمن: 8,
  تمان: 8,
  تمانيه: 8,
  ثمان: 8,
  ثمانيه: 8,
  تسع: 9,
  تسعه: 9,
  عشر: 10,
  عشره: 10,
  خمستاشر: 15,
  عشرين: 20,
  تلاتين: 30,
  ثلاثين: 30,
};

export interface ParsedDateRange {
  fromDate: string;
  toDate: string;
  lastDays?: number;
  label: string;
}

export function normalizeDigits(input: string): string {
  return String(input || "").replace(/[٠-٩۰-۹]/g, (ch) => ARABIC_INDIC_DIGIT_MAP[ch] ?? ch);
}

export function normalizeBilingualText(text: string): string {
  const digits = normalizeDigits(text);
  return digits
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ة/g, "ه")
    .replace(/ى/g, "ي")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const ARABIC_TO_LATIN_CHAR: Record<string, string> = {
  ا: "a",
  أ: "a",
  إ: "a",
  آ: "a",
  ٱ: "a",
  ء: "a",
  ؤ: "o",
  ئ: "y",
  ب: "b",
  ت: "t",
  ث: "s",
  ج: "g",
  ح: "h",
  خ: "k",
  د: "d",
  ذ: "z",
  ر: "r",
  ز: "z",
  س: "s",
  ش: "sh",
  ص: "s",
  ض: "d",
  ط: "t",
  ظ: "z",
  ع: "a",
  غ: "g",
  ف: "f",
  ق: "k",
  ك: "k",
  ل: "l",
  م: "m",
  ن: "n",
  ه: "h",
  ة: "a",
  و: "o",
  ي: "y",
  ى: "y",
};

function tokenToPhoneticSkeleton(rawToken: string): string {
  if (!rawToken) return "";
  if (/^\d+$/.test(rawToken)) return rawToken;

  let token = rawToken;
  if (/^[\u0600-\u06FF]+$/.test(token) && token.length >= 4 && token.startsWith("ال")) {
    token = token.slice(2);
  }

  let latin = "";
  for (const ch of token) {
    latin += ARABIC_TO_LATIN_CHAR[ch] ?? ch;
  }

  if (latin.length >= 6 && (latin.startsWith("el") || latin.startsWith("al"))) {
    latin = latin.slice(2);
  }

  latin = latin
    .replace(/ph/g, "f")
    .replace(/gh/g, "g")
    .replace(/kh/g, "k")
    .replace(/sh/g, "\u0001")
    .replace(/ch/g, "\u0002")
    .replace(/th/g, "s")
    .replace(/qu/g, "k")
    .replace(/c(?=[eiy])/g, "s")
    .replace(/c/g, "k")
    .replace(/q/g, "k")
    .replace(/v/g, "f")
    .replace(/p/g, "b")
    .replace(/j/g, "g")
    .replace(/z/g, "s")
    .replace(/x/g, "ks")
    .replace(/w/g, "o");

  const firstChar = latin[0] ?? "";
  const rest = latin.slice(1).replace(/[aeiouy]+/g, "");
  const combined = (/[aeiouy]/.test(firstChar) ? "a" + rest : firstChar + rest).replace(/(.)\1+/g, "$1");
  return combined
    .replace(/\u0001/g, "sh")
    .replace(/\u0002/g, "ch")
    .toLowerCase();
}

export function toPhoneticSkeleton(text: string): string {
  const norm = normalizeBilingualText(text);
  if (!norm) return "";
  return norm
    .split(" ")
    .map(tokenToPhoneticSkeleton)
    .filter(Boolean)
    .join(" ");
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesDirectToken(hayNorm: string, hayTokens: string[], token: string): boolean {
  if (/^\d+$/.test(token)) {
    return hayTokens.includes(token) || new RegExp(`(?:^|\\s)${escapeRegex(token)}(?:$|\\s)`).test(hayNorm);
  }
  if (token.length <= 3) {
    return hayTokens.some((ht) => ht === token || (ht.startsWith(token) && token.length === 3 && ht.length <= 5));
  }
  return hayNorm.includes(token);
}

export function bilingualFuzzyMatch(haystack: string, needle: string): boolean {
  const nNorm = normalizeBilingualText(needle);
  if (!nNorm) return true;
  const hNorm = normalizeBilingualText(haystack);
  if (!hNorm) return false;

  if (nNorm.length <= 3 && !nNorm.includes(" ")) {
    const hTokens = hNorm.split(" ");
    if (matchesDirectToken(hNorm, hTokens, nNorm)) return true;
  } else if (hNorm.includes(nNorm)) {
    return true;
  }

  const hTokens = hNorm.split(" ").filter(Boolean);
  const nTokens = nNorm.split(" ").filter((t) => t.length >= 2);
  if (nTokens.length === 0) return hNorm.includes(nNorm);

  if (nTokens.every((t) => matchesDirectToken(hNorm, hTokens, t))) {
    return true;
  }

  const hSkelTokens = hTokens.map(tokenToPhoneticSkeleton).filter(Boolean);
  const hSkelJoined = hSkelTokens.join("");

  const nSkelTokens = nTokens.map(tokenToPhoneticSkeleton).filter((s) => s.length >= 2);
  if (nSkelTokens.length === 0) return false;

  const nSkelJoined = nSkelTokens.join("");
  if (nSkelJoined.length >= 4 && hSkelJoined.includes(nSkelJoined)) {
    return true;
  }

  return nSkelTokens.every((ns) => {
    if (ns.length <= 2) {
      return hSkelTokens.some((hs) => hs === ns || (ns.length === 2 && hs.startsWith(ns) && /^\d+$/.test(ns)));
    }
    return hSkelTokens.some((hs) => hs.includes(ns) || (hs.length >= 4 && ns.includes(hs)));
  });
}

export function shiftYmd(ymd: string, deltaDays: number): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim());
  if (!m) return ymd;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  return dt.toISOString().slice(0, 10);
}

export function parseDateRangeFromText(text: string, todayYmd: string): ParsedDateRange | null {
  if (!text || !/^\d{4}-\d{2}-\d{2}$/.test(todayYmd)) return null;

  const digitsNorm = normalizeDigits(text);
  const explicitRange =
    /(\d{4}-\d{2}-\d{2})\s*(?:to|until|through|thru|حتى|الي|إلى|لـ|ل|[-–])\s*(\d{4}-\d{2}-\d{2})/i.exec(
      digitsNorm,
    );
  if (explicitRange) {
    const a = explicitRange[1];
    const b = explicitRange[2];
    const [fromDate, toDate] = a <= b ? [a, b] : [b, a];
    return { fromDate, toDate, label: `${fromDate} → ${toDate}` };
  }

  const norm = normalizeBilingualText(text);
  if (!norm) return null;

  const numericEn = /\b(?:last|past|within|recent)\s+(\d{1,3})\s+days?\b/i.exec(norm);
  if (numericEn) {
    const n = Math.min(365, Math.max(1, Number(numericEn[1])));
    return {
      fromDate: shiftYmd(todayYmd, -(n - 1)),
      toDate: todayYmd,
      lastDays: n,
      label: `Last ${n} day${n === 1 ? "" : "s"}`,
    };
  }

  const numericAr =
    /(?:اخر|خلال|في اخر|علي مدار|من)\s+(\d{1,3})\s+(?:ايام|يوم|تيم|ايام اللي فاتو|ايام فاتت)/i.exec(norm);
  if (numericAr) {
    const n = Math.min(365, Math.max(1, Number(numericAr[1])));
    return {
      fromDate: shiftYmd(todayYmd, -(n - 1)),
      toDate: todayYmd,
      lastDays: n,
      label: `Last ${n} day${n === 1 ? "" : "s"}`,
    };
  }

  const wordArMatch =
    /(?:اخر|خلال)\s+([\u0600-\u06FF]+)\s*(?:ايام|يوم|تيم)?/i.exec(norm);
  if (wordArMatch) {
    const wordVal = ARABIC_NUMBER_WORDS[wordArMatch[1]];
    if (wordVal) {
      const n = Math.min(365, Math.max(1, wordVal));
      return {
        fromDate: shiftYmd(todayYmd, -(n - 1)),
        toDate: todayYmd,
        lastDays: n,
        label: `Last ${n} day${n === 1 ? "" : "s"}`,
      };
    }
  }

  if (/\b(?:last|past)\s+week\b/.test(norm) || /(?:اخر|خلال)\s+اسبوع\b/.test(norm) || /الاسبوع اللي فات/.test(norm)) {
    return {
      fromDate: shiftYmd(todayYmd, -6),
      toDate: todayYmd,
      lastDays: 7,
      label: "Last 7 days",
    };
  }

  if (/\bthis\s+month\b/.test(norm) || /(?:الشهر ده|هذا الشهر|الشهر الحالي)/.test(norm)) {
    return {
      fromDate: `${todayYmd.slice(0, 7)}-01`,
      toDate: todayYmd,
      label: `This month (${todayYmd.slice(0, 7)})`,
    };
  }

  if (/\byesterday\b/.test(norm) || /\b(?:امبارح|امس)\b/.test(norm)) {
    const yest = shiftYmd(todayYmd, -1);
    return { fromDate: yest, toDate: yest, lastDays: 1, label: `Yesterday (${yest})` };
  }

  if (/\btoday\b/.test(norm) || /(?:النهارده|النهاردة|اليوم)/.test(norm)) {
    return { fromDate: todayYmd, toDate: todayYmd, lastDays: 1, label: `Today (${todayYmd})` };
  }

  return null;
}
