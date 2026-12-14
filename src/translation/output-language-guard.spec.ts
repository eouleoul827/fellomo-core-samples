import { checkOutputLanguage } from './output-language-guard';

// 2026-09-03: 번역 결과가 요청한 언어로 나왔는지 검사하는 가드의 회귀 방어.
//
//   배경: Flash-Lite 가 짧고 구어적인 입력에서 산발적으로 엉뚱한 언어로 출력한다.
//   실측(같은 입력 5회, ko→uz)에서 1회가 영어로 나왔다.
//   이 결함의 최악은 사용자가 알아챌 수 없다는 것 — 그럴듯한 다른 말이 나오므로.
//
//   ⚠️ **오탐 케이스를 절대 지우지 말 것.** 이 가드가 잘못 발동하면 정상 번역이 버려지고
//     사용자는 원문(한국어)을 보게 된다 — 결함보다 오탐이 비싸다.
//     아래 '정상 통과' 블록이 그 방어선이고, 여기 있는 문장들은 전부
//     이 세션에서 모델이 실제로 낸 정상 출력이다.
describe('checkOutputLanguage — 정상 출력은 통과시킨다 (오탐 방어)', () => {
  const OK: Array<[string, string, string]> = [
    ['ko', '오늘 학식 진짜 맛있었어요 ㅋㅋ 다들 드셔보세요', '한국어 정상'],
    ['ko', '기숙사 보증금 300만원에 월세 45만원이요', '한국어 + 숫자'],
    ['en', 'Anyone selling their major textbooks cheap this semester?', '영어 정상'],
    ['en', 'Dorm deposit is 3 million won, monthly rent is 450,000 won.', '영어 + 숫자'],
    ['zh', '学长学姐，请问食堂开到几点啊？我刚来什么都不知道', '중국어 정상'],
    ['vi', 'Tiền cọc ký túc xá 3 triệu won, tiền thuê 450.000 won/tháng nha.', '베트남어 정상'],
    ['uz', "Sunbae, siz bilasizmi, oshxona qachongacha ishlaydi?", '우즈베크어 정상'],
    ['uz', 'Garov puli 3 000 000 won, oylik ijara 450 000 won.', '우즈베크어 — 명사 나열형'],
    ['uz', 'Lanat! Avtobusdan qoldim, jinnilik!', '우즈베크어 — 짧은 구어'],
    ['mn', 'Мэдэгдэл: Намрын улирлын бүртгэлийн эцсийн хугацаа 5-р сарын 15.', '몽골어 정상'],
    ['mn', 'Аашшш, гурван даалгавар давхцаад үнэхээр уур хүрч байна.', '몽골어 — 구어'],
    ['my', 'မနက်ဖြန် စာကြည့်တိုက်မှာ တွေ့ကြမယ်နော်။', '미얀마어 정상'],
    // 판정 불가 구간 — 짧거나 문자가 거의 없으면 어떤 감지기도 못 믿는다.
    ['uz', 'OK', '너무 짧음'],
    ['uz', '3,000,000 won', '숫자 위주'],
    ['mn', 'MT', '약어만'],
    ['ko', 'GPA 4.5', '영문 약어 + 숫자'],
  ];
  it.each(OK)('%s ← %s (%s)', (tgt, text) => {
    expect(checkOutputLanguage(text, tgt)).toBe('ok');
  });

  it('빈 값·null 은 판정하지 않는다', () => {
    expect(checkOutputLanguage('', 'uz')).toBe('ok');
    expect(checkOutputLanguage(null, 'uz')).toBe('ok');
    expect(checkOutputLanguage(undefined, 'ko')).toBe('ok');
    expect(checkOutputLanguage('   ', 'ko')).toBe('ok');
  });
});

describe('checkOutputLanguage — 문자 체계가 다르면 wrong-script', () => {
  // 이 층은 오탐 위험이 사실상 없다 — 한국어 번역에 한글이 하나도 없을 수는 없다.
  const WRONG: Array<[string, string, string]> = [
    ['ko', 'Anyone selling their textbooks cheap this semester?', 'ko 요청인데 영어'],
    ['ko', '学长学姐，请问食堂开到几点啊？我刚来什么都不知道', 'ko 요청인데 중국어'],
    ['zh', 'Anyone selling their textbooks cheap this semester?', 'zh 요청인데 영어'],
    ['zh', '오늘 학식 진짜 맛있었어요 다들 드셔보세요', 'zh 요청인데 한국어'],
    ['mn', 'Anyone selling their textbooks cheap this semester?', 'mn 요청인데 영어'],
    ['mn', "Sunbae, siz bilasizmi, oshxona qachongacha ishlaydi?", 'mn 요청인데 우즈베크어'],
    ['uz', '오늘 학식 진짜 맛있었어요 ㅋㅋ 다들 드셔보세요', 'uz 요청인데 한국어'],
    ['en', '学长学姐，请问食堂开到几点啊？我刚来什么都不知道', 'en 요청인데 중국어'],
    ['vi', 'Мэдэгдэл: Намрын улирлын бүртгэлийн эцсийн хугацаа', 'vi 요청인데 몽골어'],
    ['my', 'The application deadline is tomorrow morning.', 'my 요청인데 영어'],
    ['en', 'မနက်ဖြန် စာကြည့်တိုက်မှာ တွေ့ကြမယ်နော်။', 'en 요청인데 미얀마어'],
  ];
  it.each(WRONG)('%s ← %s (%s)', (tgt, text) => {
    expect(checkOutputLanguage(text, tgt)).toBe('wrong-script');
  });
});

describe('checkOutputLanguage — 같은 라틴 문자 안의 언어 혼동은 suspect-language', () => {
  // 실측된 결함: ko→uz 요청에 영어가 나왔다(같은 입력 5회 중 1회).
  //   문자 체계가 같아 ①②로는 못 잡고 detectLanguage 판정에 의존하는 구간이라
  //   확신이 낮다 → 소비처는 바로 폴백하지 말고 1회 재시도할 것.
  it('uz 요청인데 영어가 나온 실측 케이스', () => {
    expect(
      checkOutputLanguage('Scholarship approved, they say? Congrats congrats', 'uz'),
    ).toBe('suspect-language');
  });

  it('en 요청인데 베트남어가 나오면 잡는다', () => {
    expect(
      checkOutputLanguage('Có bạn nào bán sách chuyên ngành học kỳ này giá rẻ không ạ?', 'en'),
    ).toBe('suspect-language');
  });

  it('감지 실패(null)면 통과시킨다 — 근거 없이 버리지 않는다', () => {
    // 지원 7종 밖(러시아어)은 detectLanguage 가 null 을 낸다. mn 타깃엔 키릴이 있으니
    // ① 을 통과하고, ③ 에서 null → 'ok'. 근거가 없으면 정상으로 본다.
    expect(checkOutputLanguage('Привет всем, кто знает где столовая находится', 'mn')).toBe('ok');
  });
});

// 🔴 2026-09-06: 임계값이 문자 체계를 모른다 — 실측으로 확인한 두 구멍.
//   계기: ko→zh 번역 실측에서 "我发到当근(二手交易平台)上了" 처럼 중국어 출력에 한글이
//   섞여 나왔는데 가드가 통과시켰다. 원인을 좁히려 가드를 직접 호출해 보니
//   **전량 한글 출력조차 zh 타깃에서 'ok'** 였다.
//
//   ① MIN_LETTERS_FOR_JUDGEMENT = 12 가 \p{L} 개수라, 1음절=1글자인 한글·한자에서는
//      "너무 짧아 판정 불가" 가 아니라 **완결된 문장 하나**를 뜻한다.
//      실측 경계: 한글 9자 ok · 10자 ok · 11자 ok · 12자에서야 wrong-script.
//      채팅 메시지 길이가 정확히 이 구간이라 채팅 전체가 사실상 무판정이었다.
//   ② CJK 타깃의 ① 검사는 `required.test(text)` = **필수 문자가 하나라도 있으면 통과**다.
//      라틴 타깃에는 nonLatin > latin 비율 검사가 있는데 CJK 에는 대응물이 없었다.
describe('checkOutputLanguage — 짧은 CJK 출력도 판정한다 (임계값 문자체계 인지)', () => {
  it.each([
    ['zh', '오늘 학식 개맛있었음'],   // 한글 9자 — 기존: ok
    ['zh', '밥 먹었어?'],             // 한글 4자 — 채팅 전형
    ['vi', '오늘 학식 개맛있었음'],
    ['mn', '내일 모임 취소됐대'],
  ] as const)('%s 타깃에 한국어가 나오면 잡는다: %s', (tgt, text) => {
    expect(checkOutputLanguage(text, tgt)).toBe('wrong-script');
  });

  // 대조군 — 완화가 정상 출력을 버리면 사용자는 원문(한국어)을 보게 된다. 오탐이 결함보다 비싸다.
  it.each([
    ['zh', '好的'],
    ['zh', '知道了'],
    ['zh', '我明天去图书馆看书'],
    ['ko', '밥 먹었어?'],
    ['ko', '오늘 SOP 마감이 GPA보다 중요해'],   // 라틴 약어 혼입은 정상
    ['en', 'Did you eat?'],
    ['en', 'I posted it on Karrot but it hasn\'t sold yet'],
    ['vi', 'Mình đăng lên rồi mà chưa ai mua hết nè'],
  ] as const)('정상 출력은 통과시킨다: %s ← %s', (tgt, text) => {
    expect(checkOutputLanguage(text, tgt)).toBe('ok');
  });
});

describe('checkOutputLanguage — CJK 타깃의 이물질 혼입 (비율 기준)', () => {
  it('출력의 상당 부분이 다른 문자 체계면 재시도감이다', () => {
    // 한자 9 : 한글 9 = 50%
    expect(
      checkOutputLanguage('这是韩国语 오늘 학식 개맛있었음 混合输出', 'zh'),
    ).toBe('suspect-language');
  });

  it('한 글자짜리 혼입은 일부러 통과시킨다 (고유명사 원문 유지가 허용된 동작)', () => {
    // PRESERVATION_BLOCK_ZH 가 고유명사에 "保留原文" 을 허용한다. 한 글자를 잡으려 들면
    // 정상 출력을 버리게 된다 — 이 축은 가드가 아니라 글로서리/브랜드 사전이 담당할 일이다.
    expect(checkOutputLanguage('我发到当근上了，但还没卖出去', 'zh')).toBe('ok');
  });

  it('ko 타깃에 라틴 약어가 많이 섞여도 통과시킨다 (대조군)', () => {
    expect(checkOutputLanguage('SOP랑 GPA 서류 TOPIK 성적까지 다 냈어요', 'ko')).toBe('ok');
  });
});

// 🔴 2026-09-06: 감지 수정이 가드 오탐을 뿌리에서 없앴는지 — 사슬 끝 고정.
//   실 채팅 출력 50건 측정에서 유일한 오탐이 이 문장이었다(정상 우즈베크어인데 suspect-language).
//   가드 임계를 건드려 무마하지 않고 detectLanguage 를 고쳐서 해소했으므로,
//   **가드가 무뎌지지 않았다는 대조군**이 반드시 함께 있어야 한다.
describe('checkOutputLanguage — uz 오탐 해소 (감지 수정 연동)', () => {
  it.each([
    'Tushunarli, rahmat',
    'Arzon velosiped sotib olmoqchiman',
    'Juda yaxshi, katta rahmat',
  ])('정상 우즈베크어는 통과: %s', (text) => {
    expect(checkOutputLanguage(text, 'uz')).toBe('ok');
  });

  it.each([
    'Scholarship approved, they say? Congrats congrats',
    'The cafeteria food was really good today',
  ])('uz 요청에 영어가 나오면 여전히 잡는다 (가드가 무뎌지지 않았다): %s', (text) => {
    expect(checkOutputLanguage(text, 'uz')).toBe('suspect-language');
  });
});

// 🔴 2026-11-23 PLAN-Q17 — 한국어→영어 게시글 번역이 맞게 나왔는데 감지기 오판으로 suspect-language
//   → 게시글 경로 WRONG_LANGUAGE 거절(translation.service.ts:649-651)이 되던 문장들. 이제 ok.
describe('checkOutputLanguage — PLAN-Q17 맞는 영어 번역 (2026-11-23)', () => {
  it.each([
    'Tim and Em went to the library',
    'The library is closing early this evening because of the training session',
    "The dog's toy is missing",
    'Classes began in Canada last week',
    'We are meeting at the Café near the station. Bring your São Paulo photos and the Príncipe map.',
    // 긴 글 — 계기가 여러 개 겹쳐도 영어 증거가 더 많다
    "Good morning everyone. The building opens in the evening this week, and the training session for new " +
      "students is planned for Friday. Who's coming? Please bring your reading list, and check the regular " +
      "schedule before the meeting. Tim and Em will help with the opening.",
  ])('en 요청의 영어 → ok: %s', (text) => {
    expect(checkOutputLanguage(text, 'en')).toBe('ok');
  });

  it.each([
    "Men bugun kutubxonaga bordim, kitob o'qidim",
    'Hom qua minh di hoc o thu vien',
  ])('en 요청에 우즈베크 · 베트남어가 나오면 여전히 잡는다: %s', (text) => {
    expect(checkOutputLanguage(text, 'en')).toBe('suspect-language');
  });
});
