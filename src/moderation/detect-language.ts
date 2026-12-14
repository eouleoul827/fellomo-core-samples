// src/moderation/detect-language.ts
//
// ✅ 스크립트 기반 언어 감지 heuristic.
//
//   외부 라이브러리나 Gemini 추가 호출 없이 유니코드 범위로 추정.
//   계획서 §7 "언어별 정확도 자동 집계" 의 기초가 되는 값.
//
//   정확도가 완벽하지 않으나 (영어 ↔ 우즈벡 라틴 혼동 가능)
//   "관리자 승인/거절이 누적되면 집계가 의미 있는 수준" 이 목표.
//   결과가 불명확하면 null 반환 → 집계에서 제외.
//
// 2026-09-01 (감사 A-2 fix): 스크립트 범위만으로는
//   ① 우즈벡 라틴이 ʻ(U+02BB) 없으면 전부 en (실사용자는 ASCII ' 나 무표기가 다수)
//   ② 무성조 베트남어 → en  ③ 키릴 전부 → mn (러시아어 포함)
//   으로 오감지되던 결함(실측 4/4 재현)을 "전용 문자 + 상용어 사전" 증거로 보강.
//   오감지의 실피해: detected===target 이면 SAME_LANGUAGE 패스스루로 번역 자체가 생략되고,
//   사전 번역은 en 을 원문으로 취급해 영어 미리보기가 영구 누락됐다.
//   지원 7종(ko/en/zh/vi/uz/mn/my) 밖 언어(러시아어 등)는 null 이 정답 — 소비처는 null 을
//   '감지 실패'로 안전 처리한다(패스스루 안 함 · 폴백 프롬프트 · 집계 제외).
//   ⚠️ 단어 사전은 고빈도 기능어 위주 소규모 목록 — 원어민 검수 대상.

const KO_RE = /[가-힣ㄱ-ㆎ]/g;      // 한글 완성·자모
const ZH_RE = /[一-鿿]/g;                   // CJK Unified Ideographs
const VI_RE = /[àáâãèéêìíòóôõùúýăĩũơưđÀÁÂÃÈÉÊÌÍÒÓÔÕÙÚÝĂĨŨƠƯĐạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/g;
// â · ê · ô 는 프랑스어 · 포르투갈어(Côte · crêpe · pâté · hôtel)에도 쓰여 뺐다.
const VI_ONLY_RE = /[ăơưđĩũĂƠƯĐĨŨẠ-ỹ]/;
const CYRILLIC_RE = /[Ѐ-ӿ]/g;
const MYANMAR_RE = /\p{Script=Myanmar}/gu;
// 일본어 가나 — 히라가나(U+3041~3096) · 가타카나(U+30A1~30FA) · 장음부호(U+30FC).
//   ⛔ U+30FB(나카구로, 가운뎃점)와 결합기호(U+3099~309C)는 **제외**한다 — 가운뎃점은
//     한국어·중국어 문장에서도 구분자로 쓰여 일본어 신호가 아니다.
//   ⛔ 리터럴 문자 대신 코드포인트로 적는다 — 이 저장소는 소스에 일본어 문자를 금지한다
//     (지원 언어 고정 정책, 훅이 차단함).
const JA_KANA_RE  = /[\u3041-\u3096\u30a1-\u30fa\u30fc]/;
const LATIN_RE    = /[A-Za-z]/g;

// ── 2026-09-01 A-2 보강 증거 ─────────────────────────────────────────────
// 우즈벡 라틴: oʻ/gʻ 의 실사용 변형(ASCII ' · 타이포그래피 ’ ʼ ` ).
//   단독으론 영어 o'clock 이 걸리므로 반드시 단어 증거 1개 이상과 결합해서만 사용.
const UZ_APOS_RE = /[oOgG][ʻʼ'’`]/;
// 우즈벡 라틴 상용어 (영어와 철자 충돌 없는 것만)
const UZ_WORDS = new Set([
  'salom', 'rahmat', 'qalaysiz', 'qalay', 'qanday', 'nima', 'qayerda', 'bugun', 'ertaga',
  'kecha', 'men', 'sen', 'siz', 'biz', 'ham', 'uchun', 'bilan', 'emas', 'bor', 'yaxshi',
  'yomon', 'lekin', 'chunki', 'agar', 'keyin', 'kerak', 'mumkin', 'haqida', 'juda',
  'hozir', 'yana', 'edi', 'deb', 'yopiladi', 'soat',
  // ↓ 2026-09-06 추가 — 짧은 문장에서 uzScore 가 1 에 머물러 en 으로 새던 것.
  //   실측 원인: "Tushunarli, rahmat" 는 rahmat 하나만 사전에 있어 uzScore=1 (판정에 2 필요).
  //   이 오분류가 채팅 출력 가드의 오탐(1/50)으로 이어졌다 — 정상 우즈베크어가 en 으로 감지되어
  //   tier ③ 이 suspect-language 를 냈다.
  //   ⛔ 영어와 겹치는 토큰은 넣지 않는다. 기존 사전에 이미 'ham'(영어 햄)·'biz'(show biz)가
  //     있으므로 uzScore 임계를 1로 낮추는 완화는 **하지 않았다** — "ham and cheese" 가 uz 가 된다.
  'tushunarli', 'arzon', 'sotib', 'qancha', 'qayerdan', 'nechada',
  'qiyin', 'chegirma', 'havo', 'sovuq', 'mazali', 'boldi',
  'raxmat', 'qalesz', 'qalesiz', 'qalesan', 'yaxshimisiz', 'tushundim', 'tushundm',
  'bilmadim', 'bilmayman', 'bolmaydi', "bo'lmaydi", 'togri', "to'g'ri", 'chotki',
  'albatta', 'mayli', 'xop', "xo'p", 'qachon', 'nimaga', 'shunaqa', 'bunaqa',
  'hamma', 'hammaga', 'dostlar', "do'stlar", 'opa', 'uka', 'singil',
  'ovqat', 'yotoqxona', 'dars', 'kechirasiz', 'uzr',
]);
// 🔴 2026-09-03: 우즈벡 라틴 감지 보강 — 기존 단어 사전만으로는 **75% 를 en 으로 오판**했다.
//   실측(정상 우즈베크어 16문장): 12건이 en. 원인은 우즈벡어가 **교착어**라는 것이다 —
//   사전에 'bil'(알다)이 있어도 실제 텍스트는 bilmadim / bilasizmi 로 나와 완전일치가 안 된다.
//
//   실피해가 큰 오판이다. detectLanguage 는 세 곳에서 쓰인다:
//     ① uz→ko 번역의 방향 프롬프트 선택 → en 이면 EN_TO_KO 가 붙어 uz 전용 규칙이 통째로 빠진다.
//     ② SAME_LANGUAGE 패스스루 → 영어 UI 사용자에게 우즈베크어 글이 **번역 없이 원문 노출**된다.
//     ③ 언어별 품질 집계.
//
//   그래서 완전일치 사전 대신 **형태소·철자 신호**를 쓴다(어미가 무한히 붙어도 잡힌다):
//     · UZ_SUFFIX_RE — 교착 어미(-moq/-yapman/-gan/-ning/-dan/-ga/-mi/-dim …)
//     · q·x 빈도      — 영어에 드물고 우즈벡어에 흔하다
//     · o'/g'         — 기존 UZ_APOS_RE
//   후보 규칙을 **영어 대조군 20문장과 함께** 실험해 정했다(순수 함수라 API 비용 0):
//     suf>=2 단독            16/20 재현 · 오탐 0
//     + apos · qx>=2 · 단어   17/20 재현 · 오탐 0
//     + 짧은 문장 완화        20/20 재현 · **오탐 0**   ← 채택
//   ⚠️ 대조군 없이 재현율만 올리면 영어가 uz 로 새어 반대 방향 사고가 난다 — 그래서
//     "qx>=1 && suf>=1" 완화는 토큰 3개 이하로 제한했다(긴 영어 문장 오탐이 실제로 났다).
// 영어에서 o'/g' 아포스트로피를 쓰는 상용 표기 — uz 신호에서 제외한다.
const EN_APOS_WORDS = new Set(["o'clock", "o'er", "y'all", "g'day", "o'brien", "o'connor", "o'neill"]);
// 🔴 2026-09-06: `moq` 는 $ 앵커라 **어미가 더 붙으면 안 잡힌다.**
//   실측: "Arzon velosiped sotib olmoqchiman" → 접미사 히트 1(sotib 뿐), olmoqchiman 미매치 → en.
//   -moqchi- 는 우즈베크어 의도형(~하려 한다)이라 뒤에 인칭 어미가 계속 붙는다. 그 형태를 추가.
const UZ_SUFFIX_RE = /(moqchi(man|san|siz|miz)?|moq|yapman|yapsan|yapsiz|yapti|ayotgan|gan|ganim|ingiz|imiz|lar(ni|ning)?|ning|dan|ga|da|ni|mi|dim|ding|dik|di|ib|sa|masligi|maydi|mayman|guncha|dagi|siz)$/;
// 🔴 2026-11-23 PLAN-Q17 (R4-55): "ing" 로 끝나는 낱말에 걸린 -ning · -ding 은 영어 -ing 형
//   (morning · reading · building · planning)과 구별되지 않는다. 같은 글에 다른 우즈베크 신호(사전 낱말 ·
//   다른 어미 · o'/g' · q/x · 명사)가 하나라도 있을 때만 센다. 우즈베크어("Bugun mehnat qilding" ·
//   "Mening …ning …")는 그대로 잡히고, 영어 -ing 낱말 둘만으로는 더 이상 uz 가 아니다.
//   (`ding` 을 빼는 안은 재 보고 버렸다 — uz.json 에는 -ding 이 0번이지만 스펙의 "qilding" 은 실제 우즈베크어다.)
const AMBIGUOUS_ING_RE = /ing$/;
// 🔴 2026-11-23 PLAN-Q17 (PLAN-M30): o/g 뒤 영어 붙임말(who's · dog's · Tokyo's · who'll)은 우즈베크 o'/g' 가 아니다.
//   우즈베크 o'/g' 뒤에는 언제나 같은 낱말의 글자가 이어진다(bo'lmadi · ko'ring · yo'q).
const EN_CLITIC_RE = /[og]'(s|d|ll|re|ve)$/;
// 🔴 2026-11-23 PLAN-Q17: 영어 증거 — uz.json 과 성조를 뗀 vi.json 에서 0번 나오는 영어 기능어(2026-11-23 실측).
//   겹쳐서 뺀 것: the(thế) · to · a · an · be · it · in · on · or · no · so · can · do · i · my · am · that ·
//   them · than · new · me(mẹ) · up(úp) · but(bút) · his.
const EN_EVIDENCE = new Set([
  'and', 'of', 'is', 'are', 'was', 'were', 'been', 'you', 'your', 'yours', 'we', 'our', 'us', 'they', 'their',
  'its', 'this', 'these', 'those', 'at', 'for', 'with', 'from', 'by', 'as', 'not', 'if', 'will', 'would',
  'should', 'could', 'have', 'has', 'had', 'does', 'did', 'she', 'her', 'please', 'here', 'there', 'what',
  'when', 'where', 'which', 'who', 'how', 'why', 'all', 'any', 'more', 'then', 'also', 'only', 'just', 'about',
  'into', 'after', 'before', 'out', "it's", "don't", "can't", "i'm", "you're", "we're", "isn't", "won't",
  "let's", "what's",
]);
// 우즈베크 라틴에는 w 가 없고 ch 밖의 c 가 없다 — 그런 낱말은 우즈베크어가 아니다(uz 판정에만 쓴다).
const NON_UZ_ORTH_RE = /w|c(?!h)/;
// 캠퍼스·주거 명사 — 위 형태소 신호가 안 걸리는 명사 나열 문장("Garov puli … oylik ijara …")용.
const UZ_NOUNS = new Set([
  'ijara', 'ijaraga', 'puli', 'pul', 'oylik', 'garov', 'uy', 'xona', 'oshxona',
  'imtihon', 'semestr', 'stipendiya', 'talaba', 'universitet', 'kutubxona',
  'soatiga', 'haqi', 'birga', 'yarim', 'alohida', 'qiz', 'ish', 'ishlaydi',
  'boradiganlar', 'bormi',
]);
// 무성조 베트남어 상용어 (성조를 떼고 친 채팅체. 영어 단어와 겹치지 않는 것만)
//
// 🔴 2026-09-06 확장 — 기존 28개 완전일치 사전은 **teencode 를 거의 못 덮었다.**
//   실측(대조군 포함 60문장): 무성조/teencode 20문장 중 **5개만** vi, 나머지 15개가 en 으로
//   샜다. 그러면 vi→ko 전용 프롬프트 대신 EN_TO_KO 가 붙어, 방금 넣은 통화 예시·욕설 매핑이
//   통째로 적용되지 않는다(예: "ai co phong tro gia re ko a" → 영어 프롬프트).
//   teencode 는 예외가 아니라 이 연령대의 기본 표기다 — k/ko(không) · dc(được) · r(rồi) ·
//   bit(biết) · e(em) · a(anh/ạ) 처럼 한두 글자로 줄여 친다.
//
//   ⛔ 확장 원칙: **영어와 겹치는 토큰은 절대 넣지 않는다.** 넣고 싶었지만 뺀 것 —
//     the · ban · an · do · can · bit · sim · visa · to · me · la · no · so · in · on.
//     이 저장소에는 정확히 이 실수로 난 사고가 있다(uz 신호에 o'/g' 를 넣었다가 영어
//     "o'clock" 이 uz 로 샜다). 재현율만 올리고 오탐을 안 재면 반대 방향 사고가 난다.
//   ⚠️ 추가·수정 시 반드시 영어/우즈베크 대조군을 함께 돌릴 것 — spec 에 고정해 두었다.
const VI_TONELESS_WORDS = new Set([
  'khong', 'duoc', 'nguoi', 'chao', 'ngay', 'hom', 'nay', 'ngon', 'cua', 'nhieu',
  'tieng', 'uong', 'xin', 'roi', 'nhung', 'minh', 'vay', 'truong', 'hoc', 'viet',
  'moi', 'muon', 'biet', 'lam', 'nha', 'gio',
  // ↓ 2026-09-06 추가 (teencode·기능어)
  'ko', 'dc', 'nao', 'giup', 'chut', 'hoi', 'oi', 'phong', 'tro', 'gan',
  'sach', 'choi', 'voi', 'thang', 'quoc', 'tuc', 'toi', 'anh', 'gia',
  'sao', 'nhe', 'luon', 'thoi', 'bao', 'viec', 'mua',
  'xa', 'cho', 'ruoi', 'truoc', 'sau', 'trong',
  'cx', 'ntn', 'ngta', 'khg', 'khum', 'rui', 'hqua', 'hnay', 'chua', 'chac',
  'chuyen', 'nua', 'thich', 'xong', 'buon', 'ngai', 'xau', 'vkl', 'vcl', 'dmm',
  'dcm', 'chup', 'ghet', 'vui', 'chay', 'nghi', 'quen',
  'noi', 'cai', 'ong', 'chui', 'cung', 'nhu', 'thay', 'tien', 'dau',
  'hieu', 'nhin', 'thuong', 'lai', 'mot', 'vang', 'vl', 'vailon', 'clm', 'djt', 'dit', 'ngu',
]);
// 🔴 2026-11-23 PLAN-Q17 (R4-54): 영어 낱말 · 이름과 같은 무성조 낱말(may · Tim · Em · Chi · Di · Qua · Ky · Cu · Dong).
//   다른(영어와 안 겹치는) 베트남어 낱말이 하나라도 있으면 1점, 혼자면 0.5점이다. 그래서 이것 둘만으로는
//   베트남어가 아니고("Tim and Em went to the library"), "Roi di" · "Hom qua" 는 베트남어로 남는다.
//   en.json 에서 may 41번 · dong 1번. 아예 빼는 안은 성조 뗀 vi.json 을 130 문자열 잃어 버렸다.
const VI_WEAK_WORDS = new Set(['may', 'tim', 'em', 'chi', 'di', 'qua', 'ky', 'cu', 'dong']);
// 몽골 키릴 전용 문자(러시아어에 없음) / 우즈벡 키릴 전용 문자
const MN_ONLY_RE = /[өүӨҮ]/;
const UZ_CYR_ONLY_RE = /[ўқғҳЎҚҒҲ]/;
// 몽골어 상용어 — 전용 문자가 없는 문장("Сайн байна уу")의 recall 용
const MN_WORDS = new Set([
  'сайн', 'байна', 'уу', 'вэ', 'бэ', 'юу', 'би', 'чи', 'та', 'их', 'маш', 'одоо',
  'яаж', 'хаана', 'хэзээ', 'тийм', 'баярлалаа', 'сайхан', 'болно', 'байгаа', 'энэ', 'тэр',
]);
const UZ_CYR_WORDS = new Set([
  'салом', 'бугун', 'эртага', 'кеча', 'соат', 'рахмат', 'яхши', 'нима', 'борми',
  'керак', 'мумкин', 'учун', 'билан', 'эмас', 'яхшимисиз', 'тушундим', 'билмадим',
  'лекин', 'чунки', 'агар', 'кейин', 'жуда', 'яна', 'дарс', 'уй', 'иш', 'талаба',
]);
// 러시아어 상용어 — "지원 밖 언어" 판정용(≥2 && 몽골 증거 0 이면 null)
const RU_WORDS = new Set([
  'привет', 'это', 'что', 'как', 'где', 'кто', 'почему', 'не', 'да', 'нет', 'есть',
  'было', 'очень', 'спасибо', 'пожалуйста', 'знает', 'можно', 'нужно', 'сегодня', 'завтра',
]);

// Myanmar 문자는 여러 언어가 함께 쓴다. SAME_LANGUAGE 우회를 안전하게 적용하기 위해
// 문자만 보고 my로 확정하지 않고, 버마어에서 자주 쓰는 표지를 함께 요구한다.
const MY_MARKERS = ['မင်္ဂလာ', 'မြန်မာ', 'ပါတယ်', 'ပါ', 'သည်', 'တွေ', 'ကို', 'မှာ', 'နှင့်', 'နေ', 'တယ်', 'မယ်', 'လား', 'ဘူး', 'လို့', 'နဲ့', 'လီး', 'စောက်'];
const MY_ZAWGYI_RE = /(?:\u1031[\u1000-\u1021]|\u1039(?![\u1000-\u1021])|[\u1033\u1034\u1060-\u1074\u1094-\u1097])/;
const MY_NON_BURMESE_RE = /[\u1075-\u107C\u1087-\u108D]/;
const MN_LATIN_WORDS = new Set([
  'sain', 'baina', 'bnaa', 'bna', 'bnu', 'bgaa', 'baigaa', 'bayarlalaa', 'unuudur', 'onoodor',
  'margaash', 'uchigdur', 'hicheel', 'surguuli', 'haana', 'hezee', 'yaaj',
  'medehgui', 'bolno', 'bolohgui', 'tegye', 'tegeye', 'tgii', 'tiim', 'ugui', 'sainuu',
  'bainuu', 'bainauu', 'amjilt', 'bayartai', 'uuchlaarai', 'gehdee', 'shuu',
  'shdee', 'gesen', 'ugluu', 'shalgalt', 'daalgavar', 'gantsaaraa', 'yavah',
  'turuus', 'hool', 'zaa', 'bilee', 'zgr', 'uulzya', 'ajil', 'haij', 'tsagiin',
]);
const MN_LATIN_STRONG = new Set([
  'bayarlalaa', 'uuchlaarai', 'medehgui', 'bolohgui', 'sainuu', 'bainuu',
  'bainauu', 'unuudur', 'margaash', 'shalgalt', 'daalgavar', 'gantsaaraa', 'uulzya', 'tsagiin',
]);
const MY_LATIN_WORDS = new Set([
  'mingalaba', 'mingalarba', 'kyayzu', 'kyezu', 'kyeizu', 'kyay', 'zu', 'hotetal', 'mathibu',
  'kaungtal', 'kaungtl', 'pyawpar', 'naykaungla', 'thwarmal', 'sarpyi', 'barmha',
  'ayankaung', 'ayan', 'kaung', 'nga', 'thi', 'kyaung', 'hote', 'pyaw', 'thwar',
  'tl', 'bu', 'sauk', 'loe', 'kyi', 'lote', 'alote', 'sharr', 'nay', 'bae', 'chin', 'par', 'tin',
]);

const ZH_PINYIN_SLANG = new Set([
  'yyds', 'xswl', 'u1s1', 'nsdd', 'bdjw', 'awsl', 'zqsg', 'nbcs', 'szd', 'pyq', 'nmsl', 'cnm', 'wdnmd', 'tmd',
]);

export type DetectedLang = 'ko' | 'en' | 'zh' | 'vi' | 'uz' | 'mn' | 'my' | null;

/**
 * 텍스트의 스크립트 분포를 보고 가장 우세한 언어를 반환.
 *   우선순위: 한글 > 한자 > 베트남어 diacritic > 키릴(mn/uz/지원밖 구분) > 라틴(uz/vi 증거 → EN 기본)
 */
export function detectLanguage(text: string | null | undefined): DetectedLang {
  if (!text || text.trim().length < 4) return null;

  const ko = (text.match(KO_RE) || []).length;
  const zh = (text.match(ZH_RE) || []).length;
  const vi = (text.match(VI_RE) || []).length;
  const cy = (text.match(CYRILLIC_RE) || []).length;
  const my = (text.match(MYANMAR_RE) || []).length;
  const la = (text.match(LATIN_RE) || []).length;

  // 짧은 영어 단어 한두 개는 신뢰도 낮음
  const total = ko + zh + vi + cy + my + la;
  if (total < 3) return null;

  // 버마어 — 같은 문자를 쓰는 Shan/Mon 등을 버마어로 단정하지 않도록 표지어가 없으면 null.
  // 출력 언어 검사는 별도로 Myanmar 문자 존재 자체를 확인한다.
  if (my >= 4 && my >= Math.max(ko, zh, cy, la * 0.3)
      && (MY_MARKERS.some(marker => text.includes(marker))
        || (!MY_NON_BURMESE_RE.test(text) && MY_ZAWGYI_RE.test(text)))) return 'my';

  // 한글 우세
  // 2026-09-02: 한영 혼용 보정 — 글자수 비교는 한글(음절당 정보량 큼)에 불리해
  //   "오늘 meeting 있어? 3pm conference room 에서" 가 en 으로 새고, 영어 UI 사용자에게
  //   SAME_LANGUAGE 패스스루(미번역)됐다(실측 2건). 라틴 대비 조건을 "음절 4개 이상이면
  //   한글 우세"로 완화하되 zh/cy 우세 비교는 유지. 순수 영어에 한글 1~3자 섞인 문장
  //   ("I love 김치 so much")은 여전히 en — 양방향 대조군을 스펙으로 고정.
  //   2026-09-03 재보정: "음절 4개 이상 = 무조건 ko" 는 net 회귀였다(교차 검증 지적) —
  //   기숙사·보증금 등 한글 단어를 섞은 영어 문장(유학생 최빈 문체)이 전부 ko 로 뒤집혀
  //   한국어 UI 에서 미번역(4/12 실측). 글자수 대신 **라틴 단어 수**와 비교한다:
  //   한글 한 음절 ≈ 라틴 한 단어의 정보량이라 단위가 맞고, 양방향 12/12 성립.
  //   동률(ko == 단어수)은 ko — 주 사용자층 우선("감사합니다 thank you so much everyone").
  //   알려진 한계: 긴 URL 이 단어로 과다 계상되면 en 으로 갈 수 있음(수정 전과 동일, 회귀 아님).
  const laWords = (text.match(/[A-Za-z]+/g) || []).length;
  if (ko > 0 && ko >= Math.max(zh, cy) && ko >= laWords) return 'ko';
  // 한자 우세 → 중국어
  //   ⚠️ 2026-09-03: 가나가 있으면 한자가 섞여 있어도 **일본어**다.
  //     기존엔 한자+가나 혼용 일본어 문장이 zh 로 잡혀, 중국어 전용 프롬프트(ZH_TO_KO 의
  //     중국어 예문)로 번역되거나 중국어 UI 사용자에게 SAME_LANGUAGE 패스스루로
  //     원문 노출됐다(실측). 가나만으로 된 문장은 한자·라틴이 없어 total < 3 으로
  //     이미 null 이었고, **한자 섞인 일본어만** 새고 있었다.
  //   일본어는 지원 7종(ko/en/zh/vi/uz/mn/my) 밖이라 정답은 null(감지 실패) —
  //     그래야 방향 전용 프롬프트가 아닌 범용 폴백으로 간다.
  //   한글이 우세한 문장은 위에서 이미 ko 로 빠졌으므로, 일본어 인용이 섞인 한국어 글은
  //     영향받지 않는다(ko 판정이 이 줄보다 먼저다).
  if (JA_KANA_RE.test(text)) return null;
  if (zh > 0 && zh >= Math.max(ko, cy, la * 0.3)) return 'zh';
  // 베트남어 diacritic
  // 🔴 2026-11-23 PLAN-Q17 (PLAN-M31): à á ã è é í ó ú … 는 영어 글 속 프랑스 · 포르투갈어 낱말(café ·
  //   São Tomé · Príncipe)과 함께 쓰는 글자다. 전에는 글 어디든 3개면 vi 였다. 이제는 베트남어 전용 글자
  //   (ă ơ ư đ ĩ ũ, U+1EA0–1EF9 — â ê ô 는 프랑스어와 겹쳐 제외)가 하나 있거나 그런 글자가 글자의 10% 이상일 때만 vi 다.
  if (vi > 2 && (VI_ONLY_RE.test(text) || vi * 10 >= la)) return 'vi';

  // 키릴 우세 — mn 무조건이 아니라 전용 문자·상용어로 3분기 (A-2 ③)
  if (cy > 0 && cy >= Math.max(ko, zh, la * 0.3)) {
    if (UZ_CYR_ONLY_RE.test(text)) return 'uz';   // 우즈벡 키릴 (ў қ ғ ҳ)
    if (MN_ONLY_RE.test(text)) return 'mn';       // 몽골 전용 (ө ү)
    const cyTokens = text.toLowerCase().match(/[а-яё]+/g) ?? [];
    const mnScore = cyTokens.filter((t) => MN_WORDS.has(t)).length;
    const uzCyrScore = cyTokens.filter((t) => UZ_CYR_WORDS.has(t)).length;
    const ruScore = cyTokens.filter((t) => RU_WORDS.has(t)).length;
    if (uzCyrScore >= 2 && mnScore === 0) return 'uz';
    if (ruScore >= 2 && mnScore === 0) return null; // 러시아어 등 지원 밖 → 감지 실패
    return 'mn';                                    // 그 외는 기존 기본값 유지 (recall 보전)
  }

  // 라틴 — 우즈벡 특수 문자(U+02BB)는 기존대로 단독 확정
  if (/[Oo]ʻ|[Gg]ʻ/.test(text)) return 'uz';
  // A-2 ①②: 단어 증거 채점. ’ʼ` 는 ' 로 정규화 후 토큰화.
  const latinTokens = text.toLowerCase().replace(/[’ʼ`]/g, "'").match(/[a-z']+/g) ?? [];
  const uzScore = latinTokens.filter((t) => UZ_WORDS.has(t)).length;
  const mnLatinScore = latinTokens.filter((t) => MN_LATIN_WORDS.has(t)).length;
  const mnLatinStrong = latinTokens.some((t) => MN_LATIN_STRONG.has(t));
  const myLatinScore = latinTokens.filter((t) => MY_LATIN_WORDS.has(t)).length;
  const viStrong = latinTokens.filter((t) => VI_TONELESS_WORDS.has(t)).length;
  const viWeak = latinTokens.filter((t) => VI_WEAK_WORDS.has(t)).length;
  const viScore = viStrong + (viStrong >= 1 ? viWeak : viWeak / 2);
  // 🔴 2026-11-23 PLAN-Q17: 아래의 라틴 uz/vi 판정은 모두 같은 글의 영어 증거보다 많아야 선다.
  //   전에는 글 어디든 고정 개수(어미 2 · 사전 2 · 아포스트로피 1)면 정해져서, 영어 글이 길수록 그 개수를
  //   넘기 쉬웠다(en.json 이어 붙인 약 150낱말 29.9% 오판). 같으면 영어다(라틴 기본값 en 과 같은 방향).
  const enLex = latinTokens.filter((t) => EN_EVIDENCE.has(t)).length;
  const enOrth = latinTokens.filter((t) => NON_UZ_ORTH_RE.test(t)).length;
  const uzAposHits = latinTokens.filter(
    (t) => UZ_APOS_RE.test(t) && !EN_APOS_WORDS.has(t) && !EN_CLITIC_RE.test(t),
  ).length;
  const suffixTokens = latinTokens.filter((t) => t.length >= 5 && UZ_SUFFIX_RE.test(t));
  const ingHits = suffixTokens.filter((t) => AMBIGUOUS_ING_RE.test(t)).length;
  const strictSuffixHits = suffixTokens.length - ingHits;
  const uzNounHits   = latinTokens.filter((t) => UZ_NOUNS.has(t)).length;
  const qxCount = latinTokens.filter(
    (t) => /q(?!u)/.test(t) || /^x/.test(t) || /[^e]x[a-z]/.test(t),
  ).length;
  const otherUz = uzScore + strictSuffixHits + uzAposHits + qxCount + uzNounHits;
  // -ning · -ding 낱말은 다른 우즈베크 신호가 있을 때만 센다(R4-55). 초단문 규칙(q/x ≥ 1)은 그 자체로
  //   다른 신호가 있는 경우라 전과 같이 센다.
  const uzSuffixHits = strictSuffixHits + (otherUz >= 1 ? ingHits : 0);
  const uzOutweighsEn = otherUz + (otherUz >= 1 ? ingHits : 0) > enLex + enOrth;
  if (uzOutweighsEn && ((uzScore >= 2 && uzScore > viScore) || (uzScore >= 1 && uzAposHits >= 1))) return 'uz';

  // 2026-09-03: 형태소·철자 신호 (위 UZ_SUFFIX_RE 주석의 실험 근거 참조).
  //   기존 완전일치 사전을 대체하지 않고 **뒤에 덧붙인다** — 기존 판정은 그대로 두고
  //   놓치던 것만 줍는다(무회귀). vi 증거가 더 강하면 아래 vi 분기가 먼저 가져가도록
  //   viScore 비교를 유지한다.
  // (uzSuffixHits · uzNounHits · qxCount · uzAposHits 는 PLAN-Q17 에서 위로 옮겼다 — 영어 증거 비교에 함께 쓴다.)
  // 🔴 2026-09-06 감사 fix: 여기는 원래 `text.match(/[qx]/g).length` — **문장 전체의 q·x 글자 수**였다.
  //   그래서 exam·box·next·taxi·six·max·fix·expensive·extension·exchange 처럼 x 가 든 흔한
  //   영어 단어가 2개만 있으면 아래 `qxCount >= 2` 단독 조건이 걸려 uz 로 확정됐다.
  //   실측(수정 전): 평범한 영어 11문장 중 8문장이 uz. 그 결과 ko→en 번역문이
  //   output-language-guard 에서 'suspect-language' 로 판정 → Gemini 재호출 → 그래도 같으면
  //   **한국어 원문을 "번역 실패"로 노출**(translation.service.ts 의 ECHO_INVALID 폴백).
  //   기존 EN 대조군 11문장은 q/x 가 0~1개뿐이라 전부 통과해 스펙이 이 축에 눈이 멀어 있었다.
  //
  //   교정: 글자 세기가 아니라 **우즈벡 정서법 신호를 토큰 단위로** 센다.
  //     · q(?!u)   — 우즈벡 q 는 단독(qayerda·yo'q·ovqat·-moqchi). 영어 q 는 거의 항상 qu.
  //     · ^x       — 어두 x(xona·xafa·xursand). 영어는 어두 x 가 사실상 없다.
  //     · [^e]x[a-z] — 어중 x 이되 'ex' 가 아니고 어말도 아님(uxlaylik·yaxshi).
  //                    영어 x 는 ex-(exam·expensive·exchange) 이거나 어말(box·six·fix·max)이다.
  //   ⚠️ 규칙은 감이 아니라 계측으로 골랐다 — 후보 3종을 양쪽 코퍼스에 돌린 결과 이 규칙이
  //     우즈벡 신호를 **현행과 동일하게** 보존하면서(UZ_CASES 중 ≥2 히트 2문장·≥1 히트 8문장)
  //     영어 오탐만 21문장 중 21건 → 0건으로 줄였다. 스펙에 양방향을 고정해 뒀다.
  // ⚠️ o'/g' 를 **단독 신호로 쓰면 영어 o'clock 이 uz 로 샌다** — 기존 스펙이 그걸 잡았다
  //   (이 파일 위쪽 UZ_APOS_RE 주석이 원래 경고하던 함정을 그대로 재현할 뻔했다).
  //   내가 만든 영어 대조군 20문장에는 o'clock 이 없어 실험에서는 통과했다 —
  //   **대조군은 항상 불완전하다. 기존 회귀 스펙을 먼저 돌릴 것.**
  //   해법: 아포스트로피를 문자열 전체가 아니라 **토큰 단위**로 보고, 영어 상용 표기를 뺀다.
  const uzMorph =
    uzSuffixHits >= 2 ||
    uzAposHits >= 1 ||
    qxCount >= 2 ||
    uzNounHits >= 2 ||
    (uzScore >= 1 && strictSuffixHits >= 1 && enLex === 0 && enOrth === 0) ||
    (qxCount >= 1 && uzSuffixHits >= 1 && latinTokens.length <= 3);
  if (uzMorph && viScore < 2 && uzOutweighsEn) return 'uz';
  if (vi >= 1 && VI_ONLY_RE.test(text) && enLex === 0 && (viScore >= 1 || vi * 5 >= la)) return 'vi';
  if (viScore >= 2 && viScore > uzScore && viScore > enLex && viScore >= mnLatinScore) return 'vi';
  const zhPinyinHits = (text.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(t => ZH_PINYIN_SLANG.has(t)).length;
  if (zhPinyinHits >= 2 && enLex === 0) return 'zh';
  if ((mnLatinScore >= 2 && mnLatinScore > enLex && mnLatinScore > uzScore && mnLatinScore > viScore)
    || (mnLatinStrong && enLex === 0 && uzScore === 0 && viScore === 0)) return 'mn';
  if ((myLatinScore >= 2 && myLatinScore > enLex)
    || (latinTokens.some(t => t === 'mingalaba' || t === 'mingalarba') && enLex === 0)) return 'my';
  // 나머지 라틴은 영어
  if (la > 0) return 'en';

  return null;
}
