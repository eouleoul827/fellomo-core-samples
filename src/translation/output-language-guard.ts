// src/translation/output-language-guard.ts
//
// ✅ 번역 결과가 **요청한 언어로 나왔는지** 검사한다 (2026-09-03 신설).
//
//   왜 필요한가:
//     Flash-Lite 가 짧고 구어적인 입력에서 산발적으로 **엉뚱한 언어로 출력**한다.
//     실측(같은 입력 5회, ko→uz): 1회가 영어로 나왔다
//       "장학금 됐다며? ㅊㅋㅊㅋ" → "Scholarship approved, they say? Congrats congrats"
//     같은 구간에서 정체불명 단어를 지어내는 환각도 1/5 관측됐다(Flash 는 0/5).
//
//   이 결함의 최악은 **사용자가 알아챌 수 없다는 것**이다. 번역이 안 된 게 아니라
//   그럴듯한 다른 말이 나오므로, 우즈베크어 사용자는 영어 문장을 받고도 그게 오류인지 모른다.
//   그래서 "예방"이 아니라 "검출"로 접근한다 — 조용한 오염을 **정직한 실패**로 바꾼다.
//
//   ⚠️ 설계 원칙: **오탐이 결함보다 비싸다.**
//     이 가드가 잘못 발동하면 정상 번역이 버려지고 사용자는 원문(한국어)을 보게 된다.
//     그러므로 "확신할 때만" true 를 낸다. 애매하면 통과시킨다.
//     소비처는 이 값이 true 여도 곧바로 폴백하지 말고 **1회 재시도** 후 판단할 것 —
//     temperature 0.2 라 재추첨이 실제로 다른 결과를 낸다(비결정성 실측 5회 중 2회 상이).
//
//   판정 층위 (위에서부터 확신도 순):
//     ① 스크립트 불일치 — ko 는 한글, zh 는 한자, mn 은 키릴이 **반드시** 있어야 한다.
//        정상 번역이 이걸 어길 수 없으므로 오탐 위험이 사실상 없다.
//     ② 라틴 타깃(en/vi/uz)에 비라틴 출력 — 완전히 다른 문자 체계면 확실한 실패.
//     ③ 라틴끼리(en↔vi↔uz)는 detectLanguage 판정에 의존한다. 여기가 가장 위험한 구간이라
//        detectLanguage 가 null(=확신 없음)이면 통과시킨다.
//        ⚠️ uz↔en 은 2026-09-03 감지 보강 전까지 75% 오판이었다(detect-language.ts 참조).
//        보강 후 실측 uz 재현 20/20 · 영어 오탐 0/20 이지만, 표본이 모델 출력 위주라
//        실사용자 문체에서는 다를 수 있다 — 그래서 ②까지만 즉시 폴백감이고 ③은 재시도감이다.

import { detectLanguage } from '../moderation/detect-language';
import { detectTranslationLanguage } from './translation-language';

const VI_MARK = /[àáâãèéêìíòóôõùúýăĩũơưđ\u1ea0-\u1ef9]/iu;
const VI_SPECIFIC_MARK = /[ăơưđĩũ\u1ea0-\u1ef9]/iu;
function hasSparseVietnameseEvidence(text: string): boolean {
  const normalized = text.normalize('NFC');
  const words = normalized.match(/[\p{Script=Latin}\p{M}]+/gu) ?? [];
  return words.some(word => word === word.toLowerCase() && VI_SPECIFIC_MARK.test(word))
    && new Set(words.filter(word => VI_MARK.test(word)).map(word => word.toLowerCase())).size >= 2
    && detectTranslationLanguage(normalized) !== 'en';
}

/** 문자 체계가 확정적인 언어 — 이 문자가 없으면 그 언어일 수 없다. */
const REQUIRED_SCRIPT: Record<string, RegExp> = {
  ko: /[가-힣]/,
  zh: /[一-鿿]/,
  mn: /[Ѐ-ӿ]/,
  my: /\p{Script=Myanmar}/u,
};

/** 라틴 문자를 쓰는 타깃 — 스크립트만으로는 서로 구분되지 않는다. */
const LATIN_TARGETS = new Set(['en', 'vi', 'uz']);

/** 판정을 시도할 최소 길이 — 짧으면 어떤 감지기도 신뢰할 수 없다. */
const MIN_LETTERS_FOR_JUDGEMENT = 12;

// 🔴 2026-09-06: 이 임계값은 **문자 체계마다 뜻이 달랐다.**
//   \p{L} 개수로 세면 한글·한자는 1음절=1글자라, 12 라는 값이 라틴에서는 두세 단어인데
//   한글에서는 **완결된 문장 하나**를 통째로 면제시킨다.
//   실측(가드 직접 호출): checkOutputLanguage('오늘 학식 개맛있었음', 'zh') → 'ok'.
//     한글 9자 ok · 10자 ok · 11자 ok · 12자에서야 wrong-script.
//   채팅 메시지 길이가 정확히 이 구간이라 채팅 출력은 사실상 무판정이었다.
//   → 자소 밀도로 가중한다. 한글/한자/가나 1글자 ≈ 라틴 3글자.
//   ⚠️ 완화 방향이므로 오탐이 늘 수 있다. 그런데 이 가드의 ① 은 "필수 문자가 아예 없음"
//     이라 **정상 번역이 어길 수 없는 조건**이고, 짧은 정상 출력(好的·知道了)은 가중 후에도
//     임계값 아래다 — 스펙의 대조군 8건이 그걸 고정한다.
const DENSE_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Myanmar}]/u;
const LETTER_RE = /\p{L}/u;
const DENSE_WEIGHT = 3;

function weightedLetterCount(text: string): number {
  let n = 0;
  for (const ch of text) {
    if (!LETTER_RE.test(ch)) continue;
    n += DENSE_SCRIPT_RE.test(ch) ? DENSE_WEIGHT : 1;
  }
  return n;
}

// 🔴 2026-09-06: CJK 타깃에는 라틴 타깃의 `nonLatin > latin` 에 해당하는 검사가 없었다.
//   ① 은 `required.test(text)` — **필수 문자가 하나라도 있으면 통과**라, 대부분 맞는 출력에
//   다른 문자 체계가 섞여 들어오는 오염을 못 잡는다.
//   실측: '这是韩国语 오늘 학식 개맛있었음 混合输出'(한자 9 : 한글 9) → 'ok'.
//   ⚠️ 한 글자짜리 혼입은 **일부러 통과시킨다** — PRESERVATION_BLOCK_ZH 가 고유명사에
//     "保留原文"(원문 유지)을 허용하므로 정상 출력에도 한글 고유명사가 들어올 수 있다.
//     그래서 비율 기준이고, 등급도 wrong-script 가 아니라 재시도감(suspect-language)이다.
//   ⚠️ 라틴은 이물질로 세지 않는다 — 한국어 출력의 SOP/GPA/TOPIK 같은 약어는 정상이다.
const FOREIGN_MIX_RATIO = 0.3;
const NON_LATIN_SCRIPTS: Record<string, RegExp> = {
  ko: /\p{Script=Hangul}/u,
  zh: /\p{Script=Han}/u,
  mn: /\p{Script=Cyrillic}/u,
  my: /\p{Script=Myanmar}/u,
};

export type OutputLanguageVerdict =
  /** 대상 언어가 맞거나, 판단할 근거가 부족하다 → 그대로 쓴다. */
  | 'ok'
  /** 문자 체계가 다르다 → 확실한 실패. 재시도해도 되고 바로 폴백해도 된다. */
  | 'wrong-script'
  /** 같은 문자 체계인데 다른 언어로 보인다 → 확신이 낮다. **재시도 후 판단**할 것. */
  | 'suspect-language';

/**
 * 번역 결과가 요청한 언어로 나왔는지 판정.
 *
 * @param translation 모델이 낸 번역문
 * @param targetLang  요청한 대상 언어 (ko/en/zh/vi/uz/mn/my)
 *
 * 확신이 없으면 항상 'ok' 를 낸다 — 오탐이 결함보다 비싸기 때문이다.
 */
export function checkOutputLanguage(
  translation: string | null | undefined,
  targetLang: string,
): OutputLanguageVerdict {
  if (!translation) return 'ok';
  const text = translation.trim();
  if (!text) return 'ok';

  // 글자 수가 적으면 판정하지 않는다. "OK", "3,000,000 won", 고유명사만 있는 출력 등은
  //   어떤 언어라고도 말할 수 없고, 실제로 정상인 경우가 대부분이다.
  const letters = weightedLetterCount(text);
  if (letters < MIN_LETTERS_FOR_JUDGEMENT) return 'ok';

  // ① 문자 체계가 확정적인 타깃 — 해당 문자가 하나도 없으면 그 언어일 수 없다.
  const required = REQUIRED_SCRIPT[targetLang];
  if (required && !required.test(text)) return 'wrong-script';

  // ①-b 비라틴 타깃의 이물질 혼입 — 필수 문자는 있지만 다른 문자 체계가 상당 비중이면
  //     ① 을 통과해 버린다(위 FOREIGN_MIX_RATIO 주석의 실측 참조). 라틴은 세지 않는다.
  const ownScript = NON_LATIN_SCRIPTS[targetLang];
  if (ownScript) {
    let own = 0;
    let foreign = 0;
    for (const ch of text) {
      if (!LETTER_RE.test(ch)) continue;
      if (ownScript.test(ch)) { own++; continue; }
      for (const [lang, re] of Object.entries(NON_LATIN_SCRIPTS)) {
        if (lang !== targetLang && re.test(ch)) { foreign++; break; }
      }
    }
    const total = own + foreign;
    if (total > 0 && foreign / total >= FOREIGN_MIX_RATIO) return 'suspect-language';
  }

  // ② 라틴 타깃인데 출력이 비라틴 문자 위주면 완전히 다른 언어다.
  //    (숫자·이모지·인용된 고유명사 정도가 아니라 본문이 통째로 다른 문자인 경우)
  if (LATIN_TARGETS.has(targetLang)) {
    // ⚠️ 문자 범위를 손으로 적지 말 것 — À-ỹ 는 U+00C0~U+1EF9 **연속 범위**라 키릴
    //   (U+0400~U+04FF)이 그 안에 통째로 들어간다. 처음에 그렇게 적었다가 몽골어 출력이
    //   "라틴"으로 세어져 vi 타깃 오출력을 못 잡았다(스펙이 잡았다).
    //   같은 함정을 오늘 normalizeSentenceStart 도 A-ZÀ-Ỹ 로 겪었다 — 스크립트 속성을 쓴다.
    const latin    = text.match(/\p{Script=Latin}/gu)?.length ?? 0;
    const nonLatin = text.match(/[\p{Script=Hangul}\p{Script=Han}\p{Script=Cyrillic}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Myanmar}]/gu)?.length ?? 0;
    if (nonLatin > latin) return 'wrong-script';
  }

  // ③ 같은 문자 체계 안에서의 언어 판정 — 확신이 낮은 구간.
  const detected = detectLanguage(text);
  if (detected === null) return 'ok';       // 감지 실패 = 근거 없음 → 통과
  if (detected === targetLang) return 'ok';
  if (targetLang === 'vi' && detected === 'en' && hasSparseVietnameseEvidence(text)) return 'ok';

  // 감지된 것이 비라틴 언어면 ①②에서 이미 걸렀어야 한다. 남은 것은 라틴끼리의 혼동이다.
  if (LATIN_TARGETS.has(targetLang) && LATIN_TARGETS.has(detected)) return 'suspect-language';

  // 그 외(타깃은 비라틴인데 필수 문자는 있으면서 다른 언어로 감지된 경우 등)는
  //   ① 을 통과한 이상 판단 근거가 약하다 — 통과시킨다.
  return 'ok';
}
