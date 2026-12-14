export const TRANSLATION_MONEY_INTEGRITY_VERSION = '2026-11-28.explicit-vnd.3';

export interface ExplicitVietnameseMoneyFact {
  start: number;
  end: number;
  kind: 'MONEY_VND';
  value: string;
}

const SCALE_DIGITS: Readonly<Record<string, number>> = { nghìn: 3, ngàn: 3, triệu: 6, tỷ: 9, tỉ: 9 };
const AMOUNT = /(?<![\p{L}\p{M}\p{N}_.,:+\-/\p{Sc}])(\d+(?:[.,]\d+)*)[ \t]+(triệu|nghìn|ngàn|tỷ|tỉ)[ \t]+(đồng(?:[ \t]+Việt[ \t]+Nam)?|VND)(?![\p{L}\p{M}\p{N}_])/giu;
const LITERAL = /```[\s\S]*?```|`[^`\r\n]+`|(?:https?:\/\/|www\.)[^\s<>"']+|[\w.+-]{1,64}@[\w.-]+\.[A-Za-z]{2,}|@[\p{L}\p{N}_]+/giu;
const FORMAT = new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 0 });
const LOCALES: Readonly<Record<string, string>> = {
  ko: 'ko-KR', en: 'en-US', zh: 'zh-CN', vi: 'vi-VN', uz: 'uz-Latn-UZ', mn: 'mn-MN', my: 'my-MM-u-nu-latn',
};

function precedingContext(source: string, start: number): string {
  let from = start;
  for (let round = 0; round < 3; round++) {
    while (from > 0 && (source[from - 1] === ' ' || source[from - 1] === '\t')) from--;
    from = Math.max(0, from - 12);
  }
  return source.slice(from, start);
}

function scaledInteger(coefficient: string, scaleDigits: number): bigint | null {
  const match = /^(\d{1,18})(?:[.,](\d{1,2}))?$/.exec(coefficient);
  if (!match) return null;
  const fraction = match[2] ?? '';
  return BigInt(match[1]) * 10n ** BigInt(scaleDigits)
    + BigInt(fraction.padEnd(scaleDigits, '0'));
}

function formatVnd(amount: bigint, target: string): string {
  return target === 'ko' ? `${FORMAT.format(amount)}동` : new Intl.NumberFormat(LOCALES[target], {
    style: 'currency', currency: 'VND', currencyDisplay: 'code', maximumFractionDigits: 0,
  }).format(amount);
}

export function explicitVietnameseMoneyFacts(source: string, target?: string): ExplicitVietnameseMoneyFact[] {
  if (!target || !Object.hasOwn(LOCALES, target)) return [];
  const literals = [...source.matchAll(LITERAL)].map(match => [match.index!, match.index! + match[0].length]);
  const facts: ExplicitVietnameseMoneyFact[] = [];
  for (const match of source.matchAll(AMOUNT)) {
    const start = match.index!, end = start + match[0].length;
    if (literals.some(([a, b]) => start < b && end > a)) continue;
    const before = precedingContext(source, start), after = source.slice(end);
    if (/(?:\d+(?:[.,]\d+)*[ \t]*(?:[-–—~\/]|đến|tới|và|hoặc)|[+\-−]|\p{Sc}|\b(?:USD|KRW|EUR|JPY|CNY|MNT|UZS|VND))[ \t]*$/iu.test(before)) continue;
    if (/^đồng$/iu.test(match[3])
      && /^[ \t]+(?:nghiệp|bào|chí|đội|hương|loại|minh|môn|phục|hồ|xu|tiền|ý)(?![\p{L}\p{M}])/iu.test(after)) continue;
    const amount = scaledInteger(match[1], SCALE_DIGITS[match[2].toLowerCase()]);
    if (amount === null) continue;
    facts.push({ start, end, kind: 'MONEY_VND', value: formatVnd(amount, target) });
  }
  return facts;
}

export function explicitVndMoneyFacts(source: string, target?: string): ExplicitVietnameseMoneyFact[] {
  if (!target || !Object.hasOwn(LOCALES, target)) return [];
  const facts = explicitVietnameseMoneyFacts(source, target);
  const literals = [...source.matchAll(LITERAL)].map(match => [match.index!, match.index! + match[0].length]);
  const patterns = [
    { regex: /(?<![\p{Script=Latin}\p{M}\p{N}_.,:+\-/\p{Sc}])(\d+(?:[.,]\d+)*)[ \t]*(万|亿)[ \t]*(?:越南盾(?!牌)|VND)(?![\p{Script=Latin}\p{M}\p{N}_])/giu, scales: { 万: 4, 亿: 8 } as Readonly<Record<string, number>> },
    { regex: /(?<![\p{L}\p{M}\p{N}_.,:+\-/\p{Sc}])(\d+(?:[.,]\d+)*)[ \t]+(thousand|million|billion)[ \t]+(?:Vietnamese[ \t]+dong|VND)(?![\p{L}\p{M}\p{N}_])/giu, scales: { thousand: 3, million: 6, billion: 9 } as Readonly<Record<string, number>> },
  ];
  for (const { regex, scales } of patterns) for (const match of source.matchAll(regex)) {
    const start = match.index!, end = start + match[0].length;
    if (literals.some(([a, b]) => start < b && end > a) || facts.some(fact => start < fact.end && end > fact.start)) continue;
    const before = precedingContext(source, start);
    if (/(?:\d+(?:[.,]\d+)*[ \t]*(?:万|亿|thousand|million|billion)?[ \t]*(?:[-–—~\/]|to|and|or|到|至|和|或)|[+\-−]|\p{Sc}|\b(?:USD|KRW|EUR|JPY|CNY|MNT|UZS|VND)|美元|人民币|日元|韩元)[ \t]*$/iu.test(before)) continue;
    const amount = scaledInteger(match[1], scales[match[2].toLowerCase()]);
    if (amount === null) continue;
    facts.push({ start, end, kind: 'MONEY_VND', value: formatVnd(amount, target) });
  }
  return facts.sort((a, b) => a.start - b.start);
}
