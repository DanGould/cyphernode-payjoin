import { planCutThrough, markWithdrawalsPosting, settleSession } from './cutThrough';
import { Receive } from '@prisma/client';
import { Config } from '../config';

// ---------------------------------------------------------------------------
// Module mocks
// ---------------------------------------------------------------------------

jest.mock('payjoin', () => ({ payjoin: {} }));

jest.mock('../lib/globals', () => ({
  cnClient: {
    decodeRawTransaction: jest.fn(),
    getBatchDetails: jest.fn(),
    validateAddress: jest.fn(),
    removeFromBatch: jest.fn(),
    addToBatch: jest.fn(),
    getTransaction: jest.fn(),
  },
  lock: {
    acquire: jest.fn((_keys: unknown, fn: () => unknown) => fn()),
  },
}));

jest.mock('../lib/db', () => ({
  db: {
    receive: {
      findUnique: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
    },
    cutThroughWithdrawal: {
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      delete: jest.fn(),
    },
  },
}));

jest.mock('../lib/Log2File', () => ({
  __esModule: true,
  default: {
    silly: jest.fn(), trace: jest.fn(), debug: jest.fn(),
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), fatal: jest.fn(),
  },
}));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { cnClient } = require('../lib/globals');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { db }       = require('../lib/db');

const mockConfig = {
  CUT_THROUGH_BATCHER_LABEL: 'withdrawals',
  CUT_THROUGH_MAX_WITHDRAWALS: 5,
  CUT_THROUGH_MIN_WITHDRAWAL: 10_000n,
  CUT_THROUGH_MIN_CHANGE: 20_000n,
  CUT_THROUGH_RELEASE_CONFIRMATIONS: 6,
  CUT_THROUGH_BATCH_WEBHOOK_URL: 'http://exchange/batch-webhook',
  CUT_THROUGH_PAID_CALLBACK_URL: '',
} as unknown as Config;

const DEPOSIT_ADDRESS = 'bcrt1qdeposit';
const DEPOSIT_SCRIPT  = '0014dddd';
const SENDER_SCRIPT   = '0014eeee';
const ORIGINAL_TXID   = 'aa'.repeat(32);
const PAYJOIN_TXID    = 'bb'.repeat(32);

function makeSession(overrides: Partial<Receive> = {}): Receive {
  return {
    id: 7,
    bip21: `bitcoin:${DEPOSIT_ADDRESS}?amount=0.01&pj=X`,
    address: DEPOSIT_ADDRESS,
    amount: 1_000_000n,
    fallbackTxHex: 'deadbeef',
    session: '[]',
    txid: null,
    expiryTs: new Date(Date.now() + 60_000),
    confirmedTs: null,
    cancelledTs: null,
    fallbackTs: null,
    nonPayjoinTs: null,
    fallbackAbandonedTs: null,
    failedTs: null,
    ...overrides,
  } as Receive;
}

function mockOriginal() {
  cnClient.decodeRawTransaction.mockResolvedValue({
    result: {
      tx: {
        txid: ORIGINAL_TXID,
        vout: [
          { n: 0, value: 0.5, scriptPubKey: { address: 'bcrt1qsenderchange', hex: SENDER_SCRIPT } },
          { n: 1, value: 0.01, scriptPubKey: { address: DEPOSIT_ADDRESS, hex: DEPOSIT_SCRIPT } },
        ],
      },
    },
  });
}

function heldRow(outputId: number, amount: bigint, scriptPubKey: string, extra = {}) {
  return { id: outputId * 10, receiveId: 7, outputId, outputLabel: null, address: `bcrt1q${outputId}`,
    scriptPubKey, amount, state: 'held', txid: null, requeuedOutputId: null, postingTs: null, ...extra };
}

beforeEach(() => {
  jest.clearAllMocks();
  db.cutThroughWithdrawal.findMany.mockResolvedValue([]);
  db.cutThroughWithdrawal.update.mockImplementation(({ where, data }: { where: { id: number }; data: object }) =>
    Promise.resolve({ ...heldRow(where.id / 10, 0n, ''), ...data }));
});

// ---------------------------------------------------------------------------
// planCutThrough
// ---------------------------------------------------------------------------

describe('planCutThrough — taking withdrawals from the batcher', () => {
  beforeEach(() => {
    mockOriginal();
    cnClient.getBatchDetails.mockResolvedValue({
      result: {
        outputs: [
          { outputId: 11, outputLabel: 'u11', address: 'bcrt1qa', amount: 0.004, addedTimestamp: '2026-12-18 09:00:00' },
          { outputId: 12, outputLabel: '', address: 'bcrt1qb', amount: 0.005, addedTimestamp: '2026-12-18 09:05:00' },
        ],
      },
    });
    cnClient.validateAddress.mockImplementation((address: string) =>
      Promise.resolve({ result: { isvalid: true, scriptPubKey: address === 'bcrt1qa' ? '0014aaaa' : '0014bbbb' } }));
    db.cutThroughWithdrawal.create.mockImplementation(({ data }: { data: { outputId: number } }) =>
      Promise.resolve({ id: data.outputId * 10, ...data }));
  });

  it('claims, removes from the batch, and returns withdrawal outputs plus the deposit as change', async () => {
    cnClient.removeFromBatch.mockImplementation((outputId: number) => Promise.resolve({ result: { outputId } }));
    db.cutThroughWithdrawal.update.mockImplementation(({ where, data }: { where: { id: number }; data: object }) =>
      Promise.resolve({ ...heldRow(where.id / 10, where.id === 110 ? 400_000n : 500_000n,
        where.id === 110 ? '0014aaaa' : '0014bbbb'), ...data }));

    const plan = await planCutThrough(makeSession(), mockConfig);

    expect(cnClient.getBatchDetails).toHaveBeenCalledWith({ batcherLabel: 'withdrawals' });
    expect(db.cutThroughWithdrawal.create).toHaveBeenCalledTimes(2);
    expect(db.cutThroughWithdrawal.create.mock.calls[0][0].data).toMatchObject({ outputId: 11, state: 'claiming', amount: 400_000n });
    expect(cnClient.removeFromBatch).toHaveBeenCalledWith(11);
    expect(cnClient.removeFromBatch).toHaveBeenCalledWith(12);
    expect(plan?.drainScriptPubKey).toBe(DEPOSIT_SCRIPT);
    expect(plan?.outputs).toEqual([
      { scriptPubKey: '0014aaaa', valueSats: 400_000n },
      { scriptPubKey: '0014bbbb', valueSats: 500_000n },
      { scriptPubKey: DEPOSIT_SCRIPT, valueSats: 100_000n },
    ]);
  });

  it('keeps the claim for reconciliation when the removal outcome is unknown (transport failure)', async () => {
    cnClient.removeFromBatch.mockImplementation((outputId: number) => Promise.resolve(
      outputId === 11 ? { error: { code: -32603, message: 'timeout of 60000ms exceeded' } } : { result: { outputId } }));
    db.cutThroughWithdrawal.update.mockImplementation(({ where, data }: { where: { id: number }; data: object }) =>
      Promise.resolve({ ...heldRow(where.id / 10, 500_000n, '0014bbbb'), ...data }));

    const plan = await planCutThrough(makeSession(), mockConfig);

    expect(db.cutThroughWithdrawal.delete).not.toHaveBeenCalled();
    expect(db.cutThroughWithdrawal.update).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: 110 } }));
    expect(plan?.outputs.map(o => o.scriptPubKey)).toEqual(['0014bbbb', DEPOSIT_SCRIPT]);
  });

  it('drops a withdrawal the batcher would not give up, and never pays it', async () => {
    // HTTP 200 with an error body: no outputId echoed back
    cnClient.removeFromBatch.mockImplementation((outputId: number) => Promise.resolve(
      outputId === 11 ? { result: { result: null, error: { message: 'Output not found or already spent' } } } : { result: { outputId } }));
    db.cutThroughWithdrawal.update.mockImplementation(({ where, data }: { where: { id: number }; data: object }) =>
      Promise.resolve({ ...heldRow(where.id / 10, 500_000n, '0014bbbb'), ...data }));

    const plan = await planCutThrough(makeSession(), mockConfig);

    expect(db.cutThroughWithdrawal.delete).toHaveBeenCalledWith({ where: { id: 110 } });
    expect(plan?.outputs.map(o => o.scriptPubKey)).toEqual(['0014bbbb', DEPOSIT_SCRIPT]);
  });

  it('skips a withdrawal another session already claimed (unique outputId)', async () => {
    db.cutThroughWithdrawal.create.mockImplementation(({ data }: { data: { outputId: number } }) =>
      data.outputId === 11 ? Promise.reject({ code: 'P2002' }) : Promise.resolve({ id: data.outputId * 10, ...data }));
    cnClient.removeFromBatch.mockImplementation((outputId: number) => Promise.resolve({ result: { outputId } }));
    db.cutThroughWithdrawal.update.mockImplementation(({ where, data }: { where: { id: number }; data: object }) =>
      Promise.resolve({ ...heldRow(where.id / 10, 500_000n, '0014bbbb'), ...data }));

    const plan = await planCutThrough(makeSession(), mockConfig);

    expect(cnClient.removeFromBatch).not.toHaveBeenCalledWith(11);
    expect(plan?.outputs).toHaveLength(2);
  });

  it('reuses the withdrawals it already holds on a replayed pass instead of taking new ones', async () => {
    db.cutThroughWithdrawal.findMany.mockResolvedValue([heldRow(11, 400_000n, '0014aaaa')]);

    const plan = await planCutThrough(makeSession(), mockConfig);

    expect(cnClient.getBatchDetails).not.toHaveBeenCalled();
    expect(cnClient.removeFromBatch).not.toHaveBeenCalled();
    expect(plan?.outputs).toEqual([
      { scriptPubKey: '0014aaaa', valueSats: 400_000n },
      { scriptPubKey: DEPOSIT_SCRIPT, valueSats: 600_000n },
    ]);
  });

  it('takes nothing new while a claim is stuck mid-removal', async () => {
    db.cutThroughWithdrawal.findMany.mockResolvedValue([heldRow(11, 400_000n, '0014aaaa', { state: 'claiming' })]);

    expect(await planCutThrough(makeSession(), mockConfig)).toBeNull();
    expect(cnClient.getBatchDetails).not.toHaveBeenCalled();
  });

  it('leaves the deposit alone when the original pays the deposit address twice', async () => {
    cnClient.decodeRawTransaction.mockResolvedValue({
      result: { tx: { txid: ORIGINAL_TXID, vout: [
        { n: 0, value: 0.005, scriptPubKey: { address: DEPOSIT_ADDRESS, hex: DEPOSIT_SCRIPT } },
        { n: 1, value: 0.005, scriptPubKey: { address: DEPOSIT_ADDRESS, hex: DEPOSIT_SCRIPT } },
      ] } },
    });
    expect(await planCutThrough(makeSession(), mockConfig)).toBeNull();
    expect(cnClient.getBatchDetails).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// markWithdrawalsPosting
// ---------------------------------------------------------------------------

describe('markWithdrawalsPosting — last check before the proposal is sent', () => {
  it('stamps the held rows when every withdrawal output is still held', async () => {
    db.cutThroughWithdrawal.findMany.mockResolvedValue([heldRow(11, 400_000n, '0014aaaa')]);
    expect(await markWithdrawalsPosting(7, ['0014AAAA'])).toBe(true);
    expect(db.cutThroughWithdrawal.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { receiveId: 7, state: 'held' },
    }));
  });

  it('refuses when a withdrawal in the proposal was requeued meanwhile', async () => {
    db.cutThroughWithdrawal.findMany.mockResolvedValue([]); // nothing held any more
    expect(await markWithdrawalsPosting(7, ['0014aaaa'])).toBe(false);
    expect(db.cutThroughWithdrawal.updateMany).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// settleSession
// ---------------------------------------------------------------------------

describe('settleSession — returning or closing held withdrawals', () => {
  beforeEach(() => {
    mockOriginal();
    cnClient.addToBatch.mockResolvedValue({ result: { outputId: 99 } });
  });

  it('requeues to the same batcher when an unposted session expires', async () => {
    db.receive.findUnique.mockResolvedValue(makeSession({ expiryTs: new Date(Date.now() - 1000) }));
    db.cutThroughWithdrawal.findMany.mockResolvedValue([heldRow(11, 400_000n, '0014aaaa', { outputLabel: 'u11' })]);

    await settleSession(makeSession(), mockConfig);

    expect(cnClient.addToBatch).toHaveBeenCalledWith({
      address: 'bcrt1q11', amount: 0.004, batcherLabel: 'withdrawals', outputLabel: 'u11',
      webhookUrl: 'http://exchange/batch-webhook',
    });
    // the intent is recorded before the non-idempotent addtobatch
    expect(db.cutThroughWithdrawal.update.mock.calls.map((c: any[]) => c[0])).toEqual([
      { where: { id: 110 }, data: { state: 'requeuing' } },
      { where: { id: 110 }, data: { state: 'requeued', requeuedOutputId: 99 } },
    ]);
  });

  it('keeps holding a session that is live and unposted', async () => {
    db.receive.findUnique.mockResolvedValue(makeSession());
    db.cutThroughWithdrawal.findMany.mockResolvedValue([heldRow(11, 400_000n, '0014aaaa')]);

    await settleSession(makeSession(), mockConfig);

    expect(cnClient.addToBatch).not.toHaveBeenCalled();
    expect(db.cutThroughWithdrawal.updateMany).not.toHaveBeenCalled();
  });

  it('keeps holding an expired session whose proposal was being posted (postingTs), with no confirmed outcome', async () => {
    db.receive.findUnique.mockResolvedValue(makeSession({ expiryTs: new Date(Date.now() - 1000) }));
    db.cutThroughWithdrawal.findMany.mockResolvedValue([heldRow(11, 400_000n, '0014aaaa', { postingTs: new Date() })]);

    await settleSession(makeSession(), mockConfig);

    expect(cnClient.addToBatch).not.toHaveBeenCalled();
  });

  it('marks paid once the confirmed Payjoin, which carries the withdrawal, is deep enough', async () => {
    db.receive.findUnique.mockResolvedValue(makeSession({
      session: '["PostedPayjoinProposal"]', confirmedTs: new Date(), txid: PAYJOIN_TXID,
    }));
    db.cutThroughWithdrawal.findMany.mockResolvedValue([heldRow(11, 400_000n, '0014aaaa', { postingTs: new Date() })]);
    const payjoinTx = (confirmations: number) => ({ result: { txid: PAYJOIN_TXID, confirmations, vout: [
      { n: 0, value: 0.004, scriptPubKey: { hex: '0014aaaa' } },
      { n: 1, value: 0.00599, scriptPubKey: { hex: DEPOSIT_SCRIPT } },
    ] } });

    cnClient.getTransaction.mockResolvedValue(payjoinTx(1));
    await settleSession(makeSession(), mockConfig);
    expect(db.cutThroughWithdrawal.updateMany).not.toHaveBeenCalled();

    cnClient.getTransaction.mockResolvedValue(payjoinTx(6));
    await settleSession(makeSession(), mockConfig);

    expect(db.cutThroughWithdrawal.updateMany).toHaveBeenCalledWith({
      where: { receiveId: 7, state: 'held' }, data: { state: 'paid', txid: PAYJOIN_TXID },
    });
    expect(cnClient.addToBatch).not.toHaveBeenCalled();
  });

  it('waits for depth before requeueing when the Original confirmed instead', async () => {
    db.receive.findUnique.mockResolvedValue(makeSession({
      session: '["PostedPayjoinProposal"]', confirmedTs: new Date(), nonPayjoinTs: new Date(), txid: ORIGINAL_TXID,
    }));
    db.cutThroughWithdrawal.findMany.mockResolvedValue([heldRow(11, 400_000n, '0014aaaa', { postingTs: new Date() })]);

    cnClient.getTransaction.mockResolvedValue({ result: { txid: ORIGINAL_TXID, confirmations: 2, vout: [] } });
    await settleSession(makeSession(), mockConfig);
    expect(cnClient.addToBatch).not.toHaveBeenCalled();

    cnClient.getTransaction.mockResolvedValue({ result: { txid: ORIGINAL_TXID, confirmations: 6, vout: [] } });
    await settleSession(makeSession(), mockConfig);
    expect(cnClient.addToBatch).toHaveBeenCalledTimes(1);
  });

  it('never marks paid when a confirmed tx misread as the Payjoin lacks the withdrawal outputs', async () => {
    // no nonPayjoinTs: the address callback took this for our Payjoin
    db.receive.findUnique.mockResolvedValue(makeSession({
      session: '["PostedPayjoinProposal"]', confirmedTs: new Date(), txid: 'cc'.repeat(32),
    }));
    db.cutThroughWithdrawal.findMany.mockResolvedValue([heldRow(11, 400_000n, '0014aaaa', { postingTs: new Date() })]);
    cnClient.getTransaction.mockResolvedValue({ result: { txid: 'cc'.repeat(32), confirmations: 50, vout: [
      { n: 0, value: 0.01, scriptPubKey: { hex: DEPOSIT_SCRIPT } },
    ] } });

    await settleSession(makeSession(), mockConfig);

    expect(db.cutThroughWithdrawal.updateMany).not.toHaveBeenCalled();
    expect(cnClient.addToBatch).not.toHaveBeenCalled();
  });

  it('keeps holding when the confirmed transaction is neither the Payjoin nor the Original', async () => {
    db.receive.findUnique.mockResolvedValue(makeSession({
      session: '["PostedPayjoinProposal"]', confirmedTs: new Date(), nonPayjoinTs: new Date(), txid: 'cc'.repeat(32),
    }));
    db.cutThroughWithdrawal.findMany.mockResolvedValue([heldRow(11, 400_000n, '0014aaaa', { postingTs: new Date() })]);

    await settleSession(makeSession(), mockConfig);

    expect(cnClient.addToBatch).not.toHaveBeenCalled();
    expect(db.cutThroughWithdrawal.updateMany).not.toHaveBeenCalled();
  });

  it('leaves a requeue with an unconfirmed outcome in requeuing instead of retrying it', async () => {
    db.receive.findUnique.mockResolvedValue(makeSession({ cancelledTs: new Date() }));
    db.cutThroughWithdrawal.findMany.mockResolvedValue([heldRow(11, 400_000n, '0014aaaa')]);
    cnClient.addToBatch.mockResolvedValue({ error: { code: -32603, message: 'timeout' } });

    await settleSession(makeSession(), mockConfig);

    // only the intent was written; the sweep looks at held rows only, so this is never retried blindly
    expect(db.cutThroughWithdrawal.update.mock.calls.map((c: any[]) => c[0])).toEqual([
      { where: { id: 110 }, data: { state: 'requeuing' } },
    ]);
  });
});
