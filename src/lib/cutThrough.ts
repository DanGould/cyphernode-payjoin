/**
 * Cut-through: pay pending withdrawals out of an incoming Payjoin deposit, in
 * the same transaction. These helpers are pure so the selection and output
 * rules can be tested without Cyphernode or a database; the cron code in
 * src/cron/cutThrough.ts does the I/O around them.
 */

export interface PendingWithdrawal {
  outputId: number;
  outputLabel: string | null;
  address: string;
  amountSats: bigint;
  scriptPubKey: string; // hex
  addedTs: Date;
}

export interface CutThroughLimits {
  maxWithdrawals: number;
  minWithdrawalSats: bigint;
  minChangeSats: bigint;
}

/**
 * Pick the withdrawals one deposit can pay, oldest first.
 *
 * The deposit output stays in the transaction as Bull's change, so it must
 * keep at least `minChangeSats`: the PDK deducts the receiver's fee share
 * (its contributed input and these extra outputs) from that output.
 *
 * A withdrawal whose script is also one of the sender's outputs, or the
 * deposit's own script, is skipped.
 * The sender's proposal checks match outputs by script, so such an output
 * would be read as the sender's own, and the PDK refuses a receiver output
 * that duplicates the sender's fee output.
 */
export function selectWithdrawals(
  candidates: PendingWithdrawal[],
  depositSats: bigint,
  depositScript: string,
  senderScripts: string[],
  limits: CutThroughLimits,
): PendingWithdrawal[] {
  const senderSet = new Set(senderScripts.map((s) => s.toLowerCase()));
  const deposit = depositScript.toLowerCase();
  const budget = depositSats - limits.minChangeSats;
  const seenScripts = new Set<string>();
  const selected: PendingWithdrawal[] = [];
  let total = 0n;

  const oldestFirst = [...candidates].sort((a, b) =>
    a.addedTs.getTime() - b.addedTs.getTime() || a.outputId - b.outputId);

  for (const w of oldestFirst) {
    if (selected.length >= limits.maxWithdrawals) break;
    const script = w.scriptPubKey.toLowerCase();
    if (w.amountSats < limits.minWithdrawalSats) continue;
    if (senderSet.has(script)) continue;
    // The deposit script is the drain, which the PDK finds by script.
    if (script === deposit) continue;
    // One output per script: the PDK locates the drain output by script, and
    // two withdrawals to one address are better merged by the batcher.
    if (seenScripts.has(script)) continue;
    if (total + w.amountSats > budget) continue;
    selected.push(w);
    seenScripts.add(script);
    total += w.amountSats;
  }
  return selected;
}

export interface CutThroughOutput {
  scriptPubKey: string; // hex
  valueSats: bigint;
}

/**
 * The receiver's replacement outputs: each withdrawal, plus the deposit output
 * reduced by their sum. The deposit script is also the drain, so Bull's input
 * and its fee share land on it, and the address watch on the deposit address
 * still sees both the Payjoin and the sender's Original.
 */
export function buildCutThroughOutputs(
  depositScriptPubKey: string,
  depositSats: bigint,
  withdrawals: Pick<PendingWithdrawal, 'scriptPubKey' | 'amountSats'>[],
): { outputs: CutThroughOutput[]; drainScriptPubKey: string } {
  const paidOut = withdrawals.reduce((acc, w) => acc + w.amountSats, 0n);
  if (withdrawals.some((w) => w.scriptPubKey.toLowerCase() === depositScriptPubKey.toLowerCase())) {
    throw new Error('a withdrawal pays the deposit script, which must stay unique as the drain');
  }
  if (paidOut >= depositSats) {
    throw new Error(`withdrawals (${paidOut}) must be less than the deposit (${depositSats})`);
  }
  const outputs: CutThroughOutput[] = withdrawals.map((w) => ({
    scriptPubKey: w.scriptPubKey,
    valueSats: w.amountSats,
  }));
  outputs.push({ scriptPubKey: depositScriptPubKey, valueSats: depositSats - paidOut });
  return { outputs, drainScriptPubKey: depositScriptPubKey };
}

export type SettlementAction = 'hold' | 'requeue' | 'paid' | 'wait_depth';

export interface SettlementInput {
  posted: boolean; // the session log holds PostedPayjoinProposal
  terminal: boolean; // cancelled, expired, fallback abandoned or confirmed (failed sessions still retry)
  confirmed: boolean; // the address callback set confirmedTs
  confirmedIsOriginal: boolean; // nonPayjoinTs/fallbackTs and txid is the sender's Original
  confirmedIsOther: boolean; // nonPayjoinTs/fallbackTs but txid is not the Original
  confirmations: number; // of the confirmed transaction
  confirmedPaysWithdrawals: boolean; // the confirmed transaction has every held withdrawal output
  releaseConfirmations: number;
}

/**
 * What to do with a session's held withdrawals.
 *
 * Until the proposal is posted nobody can broadcast the Payjoin (the sender
 * has not signed it), so a terminal unposted session can give them back at
 * once. After posting, only a confirmed outcome settles them: the Payjoin pays
 * them, and the Original (which double-spends the sender's inputs) frees them
 * once it is buried deep enough that a reorg can't swap the Payjoin back in.
 * Requeueing on a shallow Original risks paying a withdrawal twice, and a
 * withdrawal marked paid on a shallow Payjoin is never looked at again, so
 * both wait for the same depth. "Paid" also requires that the confirmed
 * transaction really carries the withdrawal outputs, so a misclassified
 * Original can never mark them paid.
 */
export function settlementAction(s: SettlementInput): SettlementAction {
  if (!s.posted) return s.terminal ? 'requeue' : 'hold';
  if (!s.confirmed) return 'hold';
  if (s.confirmedIsOther) return 'hold';
  if (s.confirmedIsOriginal) {
    return s.confirmations >= s.releaseConfirmations ? 'requeue' : 'wait_depth';
  }
  if (!s.confirmedPaysWithdrawals) return 'hold';
  return s.confirmations >= s.releaseConfirmations ? 'paid' : 'wait_depth';
}
