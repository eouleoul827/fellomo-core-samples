import {
  explicitVietnameseMoneyFacts,
  explicitVndMoneyFacts,
} from './translation-money-integrity';

describe('translation-money-integrity (BigInt VND verification)', () => {
  it('converts Vietnamese scaled units accurately using BigInt without float drift', () => {
    const facts = explicitVietnameseMoneyFacts('Tiền nhà là 3,5 triệu đồng mỗi tháng.', 'ko');
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({ kind: 'MONEY_VND', value: '3,500,000동' });
  });

  it('handles multi-billion VND figures accurately beyond JS Number float pitfalls', () => {
    const facts = explicitVietnameseMoneyFacts('Học phí 12,25 tỷ VND.', 'ko');
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({ kind: 'MONEY_VND', value: '12,250,000,000동' });
  });

  it('ignores non-money homonyms such as đồng nghiệp (colleague) or đồng hồ (watch)', () => {
    expect(explicitVietnameseMoneyFacts('Tôi gặp 2 triệu đồng nghiệp.', 'ko')).toEqual([]);
    expect(explicitVietnameseMoneyFacts('Mua 1 nghìn đồng hồ.', 'ko')).toEqual([]);
  });

  it('ignores monetary text inside inline code or URLs', () => {
    expect(explicitVietnameseMoneyFacts('`5 triệu đồng` https://example.com/5-trieu', 'ko')).toEqual([]);
  });

  it('extracts English and Chinese VND expressions with explicitVndMoneyFacts', () => {
    const enFacts = explicitVndMoneyFacts('Deposit is 15 million VND.', 'ko');
    expect(enFacts).toHaveLength(1);
    expect(enFacts[0].value).toBe('15,000,000동');

    const zhFacts = explicitVndMoneyFacts('押金500万越南盾。', 'ko');
    expect(zhFacts).toHaveLength(1);
    expect(zhFacts[0].value).toBe('5,000,000동');
  });
});
