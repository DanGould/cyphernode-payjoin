export default interface IBatchOutput {
  // getbatchdetails output row:
  // {"outputId":12,"outputLabel":"","address":"bc1q...","amount":0.0015,"addedTimestamp":"2026-12-18 10:00:00"}
  outputId: number;
  outputLabel?: string;
  address: string;
  amount: number;
  addedTimestamp: string;
}
