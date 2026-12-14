import { detectLanguage, DetectedLang } from '../moderation/detect-language';

// Bump when bypass evidence changes so clients discard old same-language results.
export const TRANSLATION_LANGUAGE_POLICY_VERSION = '2026-12-13.2';

// The moderation detector defaults unrecognized Latin text to English. Bypass
// needs positive evidence instead: common English grammar and campus/chat words.
// Shared forms such as no/me/an/as and proper names are not evidence on their own.
const ENGLISH_EVIDENCE = new Set([
  'i', 'my', 'you', 'your', 'yours', 'we', 'our', 'ours', 'they', 'their', 'them',
  'she', 'her', 'he', 'his', 'it', 'its', 'this', 'that', 'these', 'those',
  'am', 'are', 'is', 'was', 'were', 'been', 'being', 'have', 'has', 'had',
  'the', 'of', 'to', 'for', 'at', 'with', 'from', 'and', 'but', 'or', 'if',
  'not', 'do', 'does', 'did', 'will', 'would', 'can', 'could', 'should',
  'what', 'when', 'where', 'which', 'who', 'why', 'how', 'anyone', 'everyone',
  'please', 'hello', 'thank', 'thanks', 'sorry', 'yes', 'welcome', 'goodbye',
  'today', 'tomorrow', 'tonight', 'yesterday', 'next', 'week', 'day', 'time',
  'morning', 'evening', 'hour', 'first', 'here', 'there', 'now', 'later',
  'know', 'think', 'want', 'need', 'go', 'going', 'get', 'buy', 'see', 'meet',
  'looking', 'working', 'selling', 'taking', 'check', 'join', 'help', 'back',
  'good', 'fine', 'busy', 'cheap', 'expensive', 'separate', 'early', 'really',
  'much', 'more', 'very', 'maybe', 'anything', 'someone', 'some', 'any', 'every',
  'class', 'school', 'library', 'students', 'textbooks', 'roommate', 'rent',
  'homework', 'dinner', 'meeting', 'registration', 'deadline',
  "i'm", "i'll", "i've", "you're", "we're", "we'll", "they're", "it's",
  "that's", "don't", "doesn't", "didn't", "can't", "couldn't", "won't",
  "wouldn't", "shouldn't", "isn't", "aren't", "wasn't", "weren't",
]);
const ENGLISH_REPLIES = new Set(['hello', 'thanks', 'sorry', 'yes', 'welcome', 'goodbye']);

function hasEnglishBypassEvidence(source: string): boolean {
  const text = source.replace(/```[\s\S]*?```|`[^`\r\n]+`|(?:https?:\/\/|www\.)[^\s<>"']+|[\w.+-]{1,64}@[\w.-]+\.[A-Za-z]{2,}|@[\p{L}\p{N}_]+/gu, ' ');
  // Other unsupported scripts must not disappear when only Latin words are read.
  if (/[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(text)) return false;
  const clauses = text.split(/[.!?;,\n]+/).map(clause =>
    clause.toLowerCase().replace(/[’ʼ]/g, "'").match(/[\p{Script=Latin}\p{M}]+(?:'[\p{Script=Latin}\p{M}]+)*/gu) ?? [],
  ).filter(words => words.length > 0);
  if (!clauses.length) return false;

  return clauses.every(words => {
    // A greeting/name next to a sentence is not proof of the sentence's language.
    if (words.length === 1) return ENGLISH_REPLIES.has(words[0]);
    const evidence = words.filter(word => ENGLISH_EVIDENCE.has(word));
    return new Set(evidence).size >= 2 && evidence.length * 2 >= words.length;
  });
}

/** Keep an uncertain Latin source auto-detected by the translation provider.
 * Passing the moderation detector's English default would falsely request EN->EN
 * or select English-specific source instructions for another language.
 */
export function detectTranslationLanguage(source: string): DetectedLang {
  const detected = detectLanguage(source);
  return detected === 'en' && !hasEnglishBypassEvidence(source) ? null : detected;
}

/** Translation-only confidence gate; moderation detection remains unchanged.
 * Uncertain Latin text still reaches translation instead of being shown as English.
 */
export function isSameTranslationLanguage(source: string, target: string, detected: DetectedLang): boolean {
  if (!detected || detected !== target || hasForeignLanguageText(source, target)) return false;
  return target !== 'en' || hasEnglishBypassEvidence(source);
}

function unquotedCopyEvidence(value: string): string {
  return value.replace(
    /```[\s\S]*?```|`[^`\r\n]*`|"[^"\r\n]*"|“[^“”\r\n]*”|‘[^‘’\r\n]*’|「[^「」]*」|『[^『』]*』|«[^«»]*»|'[^'\r\n]*'|(?:https?:\/\/|www\.)[^\s<>"']+|[\w.+-]{1,64}@[\w.-]+\.[A-Za-z]{2,}|@[\p{L}\p{N}_]+/gu,
    ' ',
  );
}

export function hasCopiedWholeForeignSource(source: string, output: string, target: string): boolean {
  const original = source.normalize('NFC').trim();
  const translated = output.normalize('NFC');
  if (!original || !translated.includes(original)) return false;

  const text = unquotedCopyEvidence(original);
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length < 8) return false;

  let foreignProse = false;
  if (target !== 'ko' && letters.every(letter => /\p{Script=Hangul}/u.test(letter))) {
    const words = text.match(/[가-힣]+/gu) ?? [];
    const last = words.at(-1) ?? '';
    const subject = /^(?:나는|내가|저는|제가|우리는|우리가|너는|네가|당신은|그는|그녀는)$/u;
    const postposition = /^[가-힣]+(?:에서|에게|한테|으로|처럼|까지|부터)$/u;
    const predicate = /(?:습니다|습니까|어요|아요|예요|이에요|했어|했죠|했네|했니|있다|없다|했다|한다|된다|였다)$/u;
    foreignProse = words.length >= 3 && predicate.test(last)
      && words.slice(0, -1).some(word => subject.test(word) || postposition.test(word));
  } else if (!['mn', 'uz'].includes(target)
    && letters.every(letter => /\p{Script=Cyrillic}/u.test(letter))) {
    const words = text.match(/\p{Script=Cyrillic}+/gu) ?? [];
    foreignProse = words.length >= 5 && words.filter(word => /^\p{Ll}/u.test(word)).length >= 3;
  }
  if (!foreignProse) return false;

  const targetScript: Record<string, RegExp> = {
    ko: /\p{Script=Hangul}/gu,
    zh: /\p{Script=Han}/gu,
    mn: /\p{Script=Cyrillic}/gu,
    my: /\p{Script=Myanmar}/gu,
    en: /\p{Script=Latin}/gu,
    vi: /\p{Script=Latin}/gu,
    uz: /\p{Script=Latin}/gu,
  };
  const script = targetScript[target];
  if (!script) return false;
  const outside = unquotedCopyEvidence(translated.split(original).join(' '));
  return (outside.match(script) ?? []).length >= 4;
}

/** Conservative partial-echo guard, not a general semantic-completeness judge.
 * Reject copied Latin clauses in non-Latin output, allowing names, code and glossary terms.
 * Same-script directions and shorter clauses intentionally remain outside this heuristic.
 */
export function hasCopiedForeignClause(source: string, output: string, target: string, allowedTerms: readonly string[] = []): boolean {
  if (hasCopiedWholeForeignSource(source, output, target)) return true;
  if (!['ko', 'zh', 'mn', 'my'].includes(target)) return false;
  const clean = (value: string) => {
    let text = value.replace(/```[\s\S]*?```|`[^`\r\n]+`|(?:https?:\/\/|www\.)[^\s<>"']+|[\w.+-]{1,64}@[\w.-]+\.[A-Za-z]{2,}|@[\p{L}\p{N}_]+/gu, ' ');
    for (const term of allowedTerms) if (term) text = text.split(term).join(' ');
    return text.normalize('NFC');
  };
  const windows = (text: string) => {
    const phrases = new Set<string>();
    const runs = text.match(/[\p{Script=Latin}\p{M}]+(?:['’ʼ-][\p{Script=Latin}\p{M}]+)*(?:[ \t]+[\p{Script=Latin}\p{M}]+(?:['’ʼ-][\p{Script=Latin}\p{M}]+)*)*/gu) ?? [];
    for (const run of runs) {
      const words = run.split(/[ \t]+/);
      for (let i = 0; i + 5 <= words.length; i++) {
        const part = words.slice(i, i + 5);
        if (part.filter(word => /^\p{Ll}/u.test(word)).length >= 3) phrases.add(part.join(' ').toLowerCase());
      }
    }
    return phrases;
  };
  const original = windows(clean(source));
  return [...windows(clean(output))].some(phrase => original.has(phrase));
}

/** Only controls translation bypass; does not change moderation language detection. */
export function hasForeignLanguageText(source: string, target: string): boolean {
  const text = source.replace(/(?:https?:\/\/|www\.)[^\s<>"']+|[\w.+-]{1,64}@[\w.-]+\.[A-Za-z]{2,}|@[\p{L}\p{N}_]+/gu, ' ');
  if (target !== 'ko' && /[가-힣]{2,}/u.test(text)) return true;
  if (target !== 'zh' && /[一-鿿]{2,}/u.test(text)) return true;
  if (target !== 'mn' && target !== 'uz' && /[Ѐ-ӿ]{2,}/u.test(text)) return true;
  if (target !== 'my' && /\p{Script=Myanmar}{2,}/u.test(text)) return true;
  if (/[\u3041-\u3096\u30a1-\u30fa]{2,}/u.test(text)) return true;

  // Script runs separate foreign clauses from Korean/Chinese/Cyrillic context.
  // One loanword, ALLCAPS abbreviations and title-cased product names are not a clause.
  const runs = text.match(/[\p{Script=Latin}\p{M}]+(?:['’ʼ-][\p{Script=Latin}\p{M}]+)*(?:[ \t]+[\p{Script=Latin}\p{M}]+(?:['’ʼ-][\p{Script=Latin}\p{M}]+)*)*/gu) ?? [];
  for (const run of runs) {
    const words = run.match(/[\p{Script=Latin}\p{M}]+/gu) ?? [];
    const ordinary = words.filter(word => word.length > 1 && /^\p{Ll}/u.test(word));
    if (ordinary.length < 2) continue;
    if (!['en', 'vi', 'uz'].includes(target)) return true;
    const detected = detectLanguage(run);
    if (detected && detected !== target) return true;
  }
  return false;
}
