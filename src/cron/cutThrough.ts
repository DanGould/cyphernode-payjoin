import { CutThroughWithdrawal, Receive } from "@prisma/client";
import { db } from "../lib/db";
import logger from "../lib/Log2File";
import { Config } from "../config";
import { cnClient, lock } from "../lib/globals";
import Utils from "../lib/Utils";
import { sessionHasPostedProposal } from "../lib/payjoin";
import {
  buildCutThroughOutputs,
  CutThroughOutput,
  PendingWithdrawal,
  selectWithdrawals,
  settlementAction,
} from "../lib/cutThrough";

export interface CutThroughPlan {
  outputs: CutThroughOutput[];
  drainScriptPubKey: string;
  withdrawals: CutThroughWithdrawal[];
}

/**
 * Pending outputs of the configured Cyphernode batcher, with their scripts.
 * An output whose address Cyphernode can't validate is left in the batch.
 */
export async function fetchPendingWithdrawals(config: Config): Promise<PendingWithdrawal[]> {
  const { error, result } = await cnClient.getBatchDetails({ batcherLabel: config.CUT_THROUGH_BATCHER_LABEL });
  if (error || !result) {
    logger.error(fetchPendingWithdrawals, 'failed to get batch details:', error);
    return [];
  }

  const pending: PendingWithdrawal[] = [];
  for (const output of result.outputs ?? []) {
    if (typeof output.outputId !== 'number' || !output.address) continue;
    const { error: addrError, result: addrResult } = await cnClient.validateAddress(output.address);
    if (addrError || !addrResult?.isvalid || !addrResult.scriptPubKey) {
      logger.warn(fetchPendingWithdrawals, `skipping batcher output ${output.outputId}: address did not validate`);
      continue;
    }
    pending.push({
      outputId: output.outputId,
      outputLabel: output.outputLabel || null,
      address: output.address,
      amountSats: Utils.btcToSats(output.amount),
      scriptPubKey: addrResult.scriptPubKey,
      addedTs: new Date(output.addedTimestamp),
    });
  }
  return pending;
}

/**
 * Take withdrawals out of the batcher for this session and return the
 * receiver outputs that pay them, or null to leave the deposit untouched.
 *
 * Each withdrawal is first claimed in the database (outputId is unique), then
 * removed from the batch, and only a confirmed removal makes it `held`.
 * Cyphernode's batchspend reads its rows before it marks them spent, so a
 * removal that lands in between is still paid by that batch; running
 * batchspend on a batcher this service also drains is unsafe until that is
 * fixed there. A session that already holds withdrawals (a pass that crashed
 * before its outputs were saved) reuses them instead of taking new ones.
 */
export async function planCutThrough(receiveSess: Receive, config: Config): Promise<CutThroughPlan | null> {
  if (!receiveSess.fallbackTxHex || !receiveSess.bip21) return null;

  const { error: decodeError, result: decodeResult } = await cnClient.decodeRawTransaction({ hex: receiveSess.fallbackTxHex });
  if (decodeError || !decodeResult) {
    logger.error(planCutThrough, 'failed to decode original tx:', decodeError);
    return null;
  }
  const depositAddress = receiveSess.bip21.replace(/^bitcoin:/i, '').split('?')[0];
  const depositOutputs = decodeResult.tx.vout.filter((v) => v.scriptPubKey.address === depositAddress);
  if (depositOutputs.length !== 1) {
    // Each receiver output needs its own replacement; keep the simple case only.
    logger.info(planCutThrough, `original pays the deposit address ${depositOutputs.length} times — no cut-through`);
    return null;
  }
  const deposit = depositOutputs[0];
  const depositSats = Utils.btcToSats(deposit.value);
  const senderScripts = decodeResult.tx.vout
    .filter((v) => v.n !== deposit.n)
    .map((v) => v.scriptPubKey.hex);

  const existing = await db.cutThroughWithdrawal.findMany({
    where: { receiveId: receiveSess.id, state: { in: ['claiming', 'held'] } },
  });
  let held = existing.filter((w) => w.state === 'held');
  const stuck = existing.filter((w) => w.state === 'claiming');
  if (stuck.length > 0) {
    // Cyphernode can't tell us afterwards whether we removed these or a batch
    // paid them, so neither re-adding nor paying them is safe without a person.
    logger.error(planCutThrough,
      `session ${receiveSess.id} has withdrawals stuck in claiming — reconcile by hand:`, stuck.map((w) => w.outputId));
  }

  if (existing.length === 0) {
    const candidates = await fetchPendingWithdrawals(config);
    const selected = selectWithdrawals(candidates, depositSats, deposit.scriptPubKey.hex, senderScripts, {
      maxWithdrawals: config.CUT_THROUGH_MAX_WITHDRAWALS,
      minWithdrawalSats: config.CUT_THROUGH_MIN_WITHDRAWAL,
      minChangeSats: config.CUT_THROUGH_MIN_CHANGE,
    });
    held = [];
    for (const w of selected) {
      const row = await claimWithdrawal(receiveSess.id, w, config);
      if (row) held.push(row);
    }
  }

  if (held.length === 0) return null;

  const { outputs, drainScriptPubKey } = buildCutThroughOutputs(
    deposit.scriptPubKey.hex,
    depositSats,
    held.map((w) => ({ scriptPubKey: w.scriptPubKey, amountSats: w.amount })),
  );
  logger.info(planCutThrough, `session ${receiveSess.id} pays ${held.length} withdrawal(s) from its deposit:`,
    held.map((w) => `${w.outputId}:${w.amount}`));
  return { outputs, drainScriptPubKey, withdrawals: held };
}

async function claimWithdrawal(receiveId: number, w: PendingWithdrawal, config: Config): Promise<CutThroughWithdrawal | null> {
  let row: CutThroughWithdrawal;
  try {
    row = await db.cutThroughWithdrawal.create({
      data: {
        receiveId,
        outputId: w.outputId,
        outputLabel: w.outputLabel,
        address: w.address,
        scriptPubKey: w.scriptPubKey,
        amount: w.amountSats,
        state: 'claiming',
      },
    });
  } catch (e) {
    // P2002: another session or replica holds this output
    logger.info(claimWithdrawal, `withdrawal ${w.outputId} not claimed:`, (e as { code?: string })?.code ?? e);
    return null;
  }

  const response = await cnClient.removeFromBatch(w.outputId);
  // Cyphernode can answer HTTP 200 with an error body, so only an echoed
  // outputId counts as a removal.
  if (!response.error && response.result?.outputId === w.outputId) {
    return db.cutThroughWithdrawal.update({ where: { id: row.id }, data: { state: 'held' } });
  }

  // Only Cyphernode's own refusal proves the output is still in the batch (or
  // was already paid by it). A timeout or dropped connection may hide a
  // removal that happened, so that claim stays for a person to reconcile.
  if (removalRefused(response)) {
    logger.info(claimWithdrawal, `withdrawal ${w.outputId} was not removed from the batch (${config.CUT_THROUGH_BATCHER_LABEL}):`, response);
    await db.cutThroughWithdrawal.delete({ where: { id: row.id } });
  } else {
    logger.error(claimWithdrawal, `removefrombatch(${w.outputId}) outcome unknown — claim kept for reconciliation:`, response);
  }
  return null;
}

function removalRefused(response: { result?: unknown; error?: { message?: unknown } }): boolean {
  const bodyError = (response.result as { error?: { message?: unknown } } | undefined)?.error?.message;
  const message = String(bodyError ?? response.error?.message ?? '');
  return /Output not found or already spent|Output was not removed/.test(message);
}

/**
 * Last check before the proposal leaves this service: every withdrawal output
 * in it must still be held by this session, and those rows are stamped as
 * posting so settlement treats them as possibly paid from here on, even if
 * the PostedPayjoinProposal event is never saved.
 *
 * Returns false when a withdrawal was given back to the batch meanwhile;
 * posting would then pay it twice.
 */
export async function markWithdrawalsPosting(receiveId: number, withdrawalScripts: string[]): Promise<boolean> {
  const held = await db.cutThroughWithdrawal.findMany({ where: { receiveId, state: 'held' } });
  const heldScripts = new Set(held.map((w) => w.scriptPubKey.toLowerCase()));
  if (withdrawalScripts.some((s) => !heldScripts.has(s.toLowerCase()))) return false;
  await db.cutThroughWithdrawal.updateMany({
    where: { receiveId, state: 'held' },
    data: { postingTs: new Date() },
  });
  return true;
}

/**
 * Settle the withdrawals held by sessions: requeue them to the batcher when
 * no Payjoin can pay them, mark them paid when the Payjoin confirmed. Runs
 * whether or not cut-through is enabled, so turning it off never strands
 * held withdrawals.
 */
export async function settleCutThroughWithdrawals(config: Config) {
  const sessions = await db.receive.findMany({
    where: { withdrawals: { some: { state: 'held' } } },
  });
  const { replicaId, totalReplicas } = Utils.replicaInfo();
  const mine = sessions.filter((s) => s.id % totalReplicas === (replicaId - 1));
  for (const receiveSess of mine) {
    await settleSession(receiveSess, config);
  }
  await notifyPaidWithdrawals(config);
}

export async function settleSession(receiveSess: Receive, config: Config) {
  // Same lock as processReceiveSession, so a pass can't post while we requeue.
  await lock.acquire([receiveSess.id.toString(), receiveSess.address], async () => {
    try {
      const fresh = await db.receive.findUnique({ where: { id: receiveSess.id } });
      if (!fresh) return;
      const held = await db.cutThroughWithdrawal.findMany({ where: { receiveId: fresh.id, state: 'held' } });
      if (held.length === 0) return;

      const terminal = !!(fresh.cancelledTs || fresh.fallbackAbandonedTs || fresh.confirmedTs
        || (fresh.expiryTs && fresh.expiryTs <= new Date()));
      const posted = sessionHasPostedProposal(fresh.session) || held.some((w) => w.postingTs != null);
      const confirmed = !!fresh.confirmedTs;
      const notPayjoin = !!(fresh.nonPayjoinTs || fresh.fallbackTs);

      let confirmedIsOriginal = false;
      let confirmations = 0;
      let confirmedPaysWithdrawals = false;
      if (confirmed && fresh.txid) {
        if (fresh.fallbackTxHex) {
          const { result: decoded } = await cnClient.decodeRawTransaction({ hex: fresh.fallbackTxHex });
          confirmedIsOriginal = decoded?.tx?.txid === fresh.txid;
        }
        const { result: tx } = await cnClient.getTransaction(fresh.txid);
        confirmations = tx?.confirmations ?? 0;
        // Read the outputs off the chain rather than trust how the address
        // callback classified the transaction.
        confirmedPaysWithdrawals = !!tx && held.every((w) => tx.vout.some((v) =>
          v.scriptPubKey.hex.toLowerCase() === w.scriptPubKey.toLowerCase() && Utils.btcToSats(v.value) === w.amount));
      }

      const action = settlementAction({
        posted,
        terminal,
        confirmed,
        confirmedIsOriginal,
        confirmedIsOther: confirmed && notPayjoin && !confirmedIsOriginal,
        confirmations,
        confirmedPaysWithdrawals,
        releaseConfirmations: config.CUT_THROUGH_RELEASE_CONFIRMATIONS,
      });
      logger.debug(settleSession, `session ${fresh.id}: ${held.length} held withdrawal(s) → ${action}`);

      if (action === 'paid') {
        await db.cutThroughWithdrawal.updateMany({
          where: { receiveId: fresh.id, state: 'held' },
          data: { state: 'paid', txid: fresh.txid },
        });
        logger.info(settleSession, `session ${fresh.id}: Payjoin ${fresh.txid} paid ${held.length} withdrawal(s)`);
      } else if (action === 'requeue') {
        for (const w of held) await requeueWithdrawal(w, config);
      } else if (posted && confirmed && !confirmedIsOriginal && notPayjoin) {
        logger.warn(settleSession, `session ${fresh.id}: confirmed tx ${fresh.txid} is neither the Payjoin nor the Original — keeping withdrawals held`);
      }
    } catch (e) {
      logger.error(settleSession, `failed to settle withdrawals for session ${receiveSess.id}:`, e);
    }
  });
}

/**
 * addtobatch is not idempotent once a batch has paid the first copy, so the
 * row moves to `requeuing` first and is never retried on its own: a requeue
 * whose outcome isn't confirmed waits for a person, like a stuck claim.
 */
async function requeueWithdrawal(w: CutThroughWithdrawal, config: Config) {
  await db.cutThroughWithdrawal.update({ where: { id: w.id }, data: { state: 'requeuing' } });
  const { error, result } = await cnClient.addToBatch({
    address: w.address,
    amount: Number(Utils.satsToBtc(w.amount)),
    batcherLabel: config.CUT_THROUGH_BATCHER_LABEL,
    ...(w.outputLabel ? { outputLabel: w.outputLabel } : {}),
    ...(config.CUT_THROUGH_BATCH_WEBHOOK_URL ? { webhookUrl: config.CUT_THROUGH_BATCH_WEBHOOK_URL } : {}),
  });
  if (error || typeof result?.outputId !== 'number') {
    logger.error(requeueWithdrawal, `failed to return withdrawal ${w.outputId} to the batch — left in requeuing for reconciliation:`, error ?? result);
    return;
  }
  await db.cutThroughWithdrawal.update({
    where: { id: w.id },
    data: { state: 'requeued', requeuedOutputId: result.outputId },
  });
  logger.info(requeueWithdrawal, `withdrawal ${w.outputId} returned to the batch as output ${result.outputId}`);
}

async function notifyPaidWithdrawals(config: Config) {
  if (!config.CUT_THROUGH_PAID_CALLBACK_URL) return;
  // At-least-once: a crash between the POST and calledBackTs sends it again,
  // so the receiver should dedupe on outputId.
  const unsent = await db.cutThroughWithdrawal.findMany({ where: { state: 'paid', calledBackTs: null } });
  const { replicaId, totalReplicas } = Utils.replicaInfo();
  for (const w of unsent.filter((row) => row.receiveId % totalReplicas === (replicaId - 1))) {
    const response = await Utils.post(config.CUT_THROUGH_PAID_CALLBACK_URL, Utils.sanitizeResponse({
      outputId: w.outputId,
      outputLabel: w.outputLabel,
      address: w.address,
      amount: Utils.satsToBtc(w.amount),
      txid: w.txid,
      receiveId: w.receiveId,
    }));
    if (response.status >= 200 && response.status < 300) {
      await db.cutThroughWithdrawal.update({ where: { id: w.id }, data: { calledBackTs: new Date() } });
    }
  }
}
