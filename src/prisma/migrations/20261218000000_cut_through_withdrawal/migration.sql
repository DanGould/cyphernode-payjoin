-- Pending batcher withdrawals paid out of a Payjoin deposit (cut-through).
-- The unique output_id is the claim: one receive session at most can hold a
-- given batcher output.
CREATE TABLE "cut_through_withdrawal" (
    "id" SERIAL NOT NULL,
    "receive_id" INTEGER NOT NULL,
    "output_id" INTEGER NOT NULL,
    "output_label" TEXT,
    "address" TEXT NOT NULL,
    "script_pubkey" TEXT NOT NULL,
    "amount" BIGINT NOT NULL,
    "state" TEXT NOT NULL,
    "txid" TEXT,
    "requeued_output_id" INTEGER,
    "posting_ts" TIMESTAMP(3),
    "called_back_ts" TIMESTAMP(3),
    "created_ts" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_ts" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "cut_through_withdrawal_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "cut_through_withdrawal_output_id_key" ON "cut_through_withdrawal"("output_id");
CREATE INDEX "cut_through_withdrawal_receive_id_idx" ON "cut_through_withdrawal"("receive_id");
CREATE INDEX "cut_through_withdrawal_state_idx" ON "cut_through_withdrawal"("state");

-- AddForeignKey
ALTER TABLE "cut_through_withdrawal" ADD CONSTRAINT "cut_through_withdrawal_receive_id_fkey" FOREIGN KEY ("receive_id") REFERENCES "receive"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
