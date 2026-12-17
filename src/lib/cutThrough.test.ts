import { buildCutThroughOutputs, PendingWithdrawal, selectWithdrawals, settlementAction, SettlementInput } from './cutThrough';

const LIMITS = { maxWithdrawals: 5, minWithdrawalSats: 10_000n, minChangeSats: 20_000n };
const DEPOSIT = '0014dd';

function withdrawal(outputId: number, amountSats: bigint, scriptPubKey: string, minutesAgo: number): PendingWithdrawal {
  return {
    outputId,
    outputLabel: `w${outputId}`,
    address: `bcrt1qw${outputId}`,
    amountSats,
    scriptPubKey,
    addedTs: new Date(Date.now() - minutesAgo * 60_000),
  };
}

describe('selectWithdrawals', () => {
  it('takes the oldest withdrawals first while the deposit keeps the minimum change', () => {
    const candidates = [
      withdrawal(3, 300_000n, '0014cc', 1),
      withdrawal(1, 400_000n, '0014aa', 30),
      withdrawal(2, 500_000n, '0014bb', 20),
    ];
    const selected = selectWithdrawals(candidates, 1_000_000n, DEPOSIT, [], LIMITS);
    // 400k + 500k = 900k leaves 100k change; adding 300k would overspend
    expect(selected.map(w => w.outputId)).toEqual([1, 2]);
  });

  it('skips one that does not fit and keeps filling with later ones', () => {
    const candidates = [
      withdrawal(1, 990_000n, '0014aa', 30),
      withdrawal(2, 100_000n, '0014bb', 20),
    ];
    expect(selectWithdrawals(candidates, 1_000_000n, DEPOSIT, [], LIMITS).map(w => w.outputId)).toEqual([2]);
  });

  it('never spends into the minimum change', () => {
    const candidates = [withdrawal(1, 980_001n, '0014aa', 30)];
    expect(selectWithdrawals(candidates, 1_000_000n, DEPOSIT, [], LIMITS)).toEqual([]);
    const exact = [withdrawal(1, 980_000n, '0014aa', 30)];
    expect(selectWithdrawals(exact, 1_000_000n, DEPOSIT, [], LIMITS).map(w => w.outputId)).toEqual([1]);
  });

  it('skips withdrawals to a script the sender also pays, case-insensitively', () => {
    const candidates = [withdrawal(1, 100_000n, '0014AA', 30), withdrawal(2, 100_000n, '0014bb', 20)];
    expect(selectWithdrawals(candidates, 1_000_000n, DEPOSIT, ['0014aa'], LIMITS).map(w => w.outputId)).toEqual([2]);
  });

  it('skips a withdrawal to the deposit script, which must stay unique as the drain', () => {
    const candidates = [withdrawal(1, 100_000n, '0014DD', 30), withdrawal(2, 100_000n, '0014bb', 20)];
    expect(selectWithdrawals(candidates, 1_000_000n, DEPOSIT, [], LIMITS).map(w => w.outputId)).toEqual([2]);
  });

  it('takes at most one withdrawal per script', () => {
    const candidates = [withdrawal(1, 100_000n, '0014aa', 30), withdrawal(2, 100_000n, '0014aa', 20)];
    expect(selectWithdrawals(candidates, 1_000_000n, DEPOSIT, [], LIMITS).map(w => w.outputId)).toEqual([1]);
  });

  it('skips dust and respects the count limit', () => {
    const candidates = [
      withdrawal(1, 9_999n, '0014aa', 30),
      ...[2, 3, 4, 5, 6, 7].map((id) => withdrawal(id, 10_000n, `0014${id}${id}`, 30 - id)),
    ];
    const selected = selectWithdrawals(candidates, 1_000_000n, DEPOSIT, [], { ...LIMITS, maxWithdrawals: 3 });
    expect(selected.map(w => w.outputId)).toEqual([2, 3, 4]);
  });

  it('returns nothing when the deposit is below the minimum change', () => {
    expect(selectWithdrawals([withdrawal(1, 10_000n, '0014aa', 1)], 15_000n, DEPOSIT, [], LIMITS)).toEqual([]);
  });
});

describe('buildCutThroughOutputs', () => {
  it('pays each withdrawal and keeps the rest of the deposit on the deposit script as the drain', () => {
    const { outputs, drainScriptPubKey } = buildCutThroughOutputs('0014dd', 1_000_000n, [
      { scriptPubKey: '0014aa', amountSats: 400_000n },
      { scriptPubKey: '0014bb', amountSats: 500_000n },
    ]);
    expect(drainScriptPubKey).toBe('0014dd');
    expect(outputs).toEqual([
      { scriptPubKey: '0014aa', valueSats: 400_000n },
      { scriptPubKey: '0014bb', valueSats: 500_000n },
      { scriptPubKey: '0014dd', valueSats: 100_000n },
    ]);
    // value is conserved, so the receiver needs no extra input to fund them
    expect(outputs.reduce((a, o) => a + o.valueSats, 0n)).toBe(1_000_000n);
  });

  it('refuses a withdrawal to the deposit script', () => {
    expect(() => buildCutThroughOutputs('0014dd', 1_000_000n, [{ scriptPubKey: '0014dd', amountSats: 100n }])).toThrow();
  });

  it('refuses withdrawals that use up the whole deposit', () => {
    expect(() => buildCutThroughOutputs('0014dd', 100n, [{ scriptPubKey: '0014aa', amountSats: 100n }])).toThrow();
  });
});

describe('settlementAction', () => {
  const base: SettlementInput = {
    posted: false, terminal: false, confirmed: false,
    confirmedIsOriginal: false, confirmedIsOther: false, confirmations: 0, releaseConfirmations: 6,
    confirmedPaysWithdrawals: false,
  };

  it('holds while an unposted session is still live', () => {
    expect(settlementAction(base)).toBe('hold');
  });

  it('requeues at once when an unposted session ends (nobody can broadcast the Payjoin)', () => {
    expect(settlementAction({ ...base, terminal: true })).toBe('requeue');
  });

  it('holds a posted session with no confirmed outcome, even after expiry', () => {
    expect(settlementAction({ ...base, posted: true, terminal: true })).toBe('hold');
  });

  it('marks paid once the Payjoin carrying the withdrawals is buried as deep as a requeue needs', () => {
    const payjoin = { ...base, posted: true, terminal: true, confirmed: true, confirmedPaysWithdrawals: true };
    expect(settlementAction({ ...payjoin, confirmations: 1 })).toBe('wait_depth');
    expect(settlementAction({ ...payjoin, confirmations: 6 })).toBe('paid');
  });

  it('never marks paid when the confirmed transaction lacks the withdrawal outputs', () => {
    // e.g. the Original, misread as the Payjoin by the address callback
    expect(settlementAction({ ...base, posted: true, terminal: true, confirmed: true, confirmations: 100 })).toBe('hold');
  });

  it('waits for depth before requeueing on a confirmed Original', () => {
    const original = { ...base, posted: true, terminal: true, confirmed: true, confirmedIsOriginal: true };
    expect(settlementAction({ ...original, confirmations: 5 })).toBe('wait_depth');
    expect(settlementAction({ ...original, confirmations: 6 })).toBe('requeue');
  });

  it('holds when the confirmed transaction is neither the Payjoin nor the Original', () => {
    expect(settlementAction({ ...base, posted: true, confirmed: true, confirmedIsOther: true, confirmations: 100 })).toBe('hold');
  });
});
