/** Names for the figures on the investor screens and papers. One place, one wording. */
export const LINE_LABEL: Record<string, string> = {
  booksGap: "চলমান অর্ডার ও খাতার হিসাবের পার্থক্য",
  replacedPart: "যাঁর অংশ এই চুক্তি নিচ্ছে, তাঁর মূলধন বাদ",
  treasury: "ট্রেজারি",
  withCourier: "কুরিয়ারের কাছে",
  cashNotDeposited: "জমা হয়নি এমন নগদ",
  customerDue: "গ্রাহকের কাছে পাওনা (কুরিয়ার চার্জ বাদে)",
  stock: "স্টকের মাল, কেনা দামে",
  stockComingBack: "ফেরত-পথে থাকা মাল",
  prepaid: "অগ্রিম দেওয়া খরচ, যা সামনে কাটবে",
  supplierDue: "সরবরাহকারীর বাকি",
  partnerDue: "পার্টনারদের পকেটের পাওনা",
  ownerSalaryDue: "মালিকের বকেয়া বেতন",
  outsideParcels: "অন্যের পার্সেলের টাকা",
  debts: "দেনা",
  batchInvestors: "চালানের investor-দের অংশ",
  exitDue: "বের হওয়া investor-দের পাওনা",
  held: "আমানত, এখনো খাটছে না",
  investorUndrawn: "investor-দের না-তোলা লাভ",
  ownersUndrawn: "মালিকদের না-তোলা লাভ",
};

export const CAUSE_LABEL: Record<string, string> = {
  runningOrders: "চলমান অর্ডার, এখনো লাভে ধরা হয়নি",
  pendingOrders: "Pending অর্ডারের টাকা",
  stock: "স্টকের গড় দামের ওঠানামা",
  courierPayouts: "কুরিয়ার payout-এর গরমিল",
  orderDrift: "পুরোনো অর্ডারের অমিল",
  corrections: "ট্রেজারির গরমিল সংশোধন",
};

export const PROFIT_LINE_LABEL: Record<string, string> = {
  orders: "শেষ হওয়া অর্ডারের লাভ",
  badDebts: "অনাদায়ী অর্ডারের লস",
  adSpend: "বুস্টিং ও বিজ্ঞাপন",
  internalPurchases: "ভাড়া, বেতন, সরঞ্জামসহ ভেতরের খরচ",
  miscExpense: "পার্টনারদের লেখা অন্য খরচ",
  stockLoss: "নষ্ট, হারানো বা উপহারের মাল",
  stockBack: "হারানো ধরা মাল, যা পরে পাওয়া গেছে",
  handWrittenExpense: "ট্রেজারিতে হাতে লেখা খরচ",
  otherIncome: "অন্য আয়",
  debtWaived: "অর্থদাতা দেনায় যে ছাড় দিয়েছেন",
  ownerCostsAddedBack: "মালিকের নিজের খরচ, পুলে ফেরত",
  relatedPartyAddedBack: "আত্মীয়ের কাছে বাড়তি দাম, পুলে ফেরত",
  ownerSalary: "মালিকের বেতন",
  batchInvestors: "চালানের investor-দের অংশ",
  batchNegligenceAddedBack: "চালানে মালিকের অবহেলার লস, পুলে ফেরত",
  batchSales: "চালানের মাল বিক্রি",
  batchOrderCosts: "ওই অর্ডারগুলোর কুরিয়ার, COD, উপহার ও ফেরতের খরচ",
  batchUnpaid: "যে টাকা গ্রাহক দেননি",
  batchPackaging: "প্যাকেজিং",
  batchGoods: "বিক্রি হওয়া মালের কেনা দাম",
  batchLost: "নষ্ট বা হারানো মাল, কেনা দামে",
  batchCosts: "চালানে ধরা বিজ্ঞাপন ও বিশেষ খরচ",
  batchNegligence: "অবহেলার লস, ব্যবসা পুষিয়ে দিয়েছে",
  batchLeftover: "শেষে বাকি মাল ব্যবসা কিনে নিয়েছে, কেনা দামের চেয়ে কমবেশি",
};

export const TAG_LABEL: Record<string, string> = {
  EXPENSE: "ব্যবসার খরচ",
  OTHER_INCOME: "অন্য আয়",
  OWNER_DRAW: "মালিকের তোলা",
  CORRECTION: "আগের ভুল এন্ট্রির সংশোধন",
  OWNER_SALARY: "মালিকের বেতন",
  OWNER_COST: "মালিকের ব্যক্তিগত খরচ বা অবহেলার লস",
  RELATED_PARTY: "মালিক বা আত্মীয়ের কাছ থেকে কেনা",
};

export const ACK_LABEL = {
  NOT_SENT: "পাঠানো হয়নি",
  WAITING: "উত্তরের অপেক্ষা",
  ACCEPTED: "মেনে নিয়েছেন",
  SILENT: "সময় পার, আপত্তি নেই",
  DISPUTED: "আপত্তি আছে",
} as const;
export const ROUTE_LABEL = {
  CASH: "একবারে নগদ",
  INSTALMENTS: "ঠিক করা মূল্যে কিস্তিতে",
  SELL_DOWN: "মাল বেচে ধাপে ধাপে",
  TRANSFER: "অন্য কেউ অংশ কিনলেন",
  SHARES: "কোম্পানির share নিলেন",
} as const;

export const SHARE_EVENT_LABEL = {
  OPENING: "শুরুর share",
  ISSUE: "নতুন share দেওয়া",
  TRANSFER: "মালিক বদল",
  BUYBACK: "ব্যবসা ফেরত কিনল",
  CONVERT: "বিনিয়োগ থেকে share",
} as const;

/** The same question when an owner sells, about the seller's own undrawn part. */
export const SOLD_LABEL = {
  IN_PRICE: "দামের ভেতরে আছে, share-এর সাথে চলে যাবে",
  OWED: "দামের বাইরে, বিক্রেতা পরে আলাদা তুলবেন",
} as const;

export const PRIOR_LABEL = {
  IN_PRICE: "ব্যবসায় থাকবে, কোম্পানির মূল্যে ধরা আছে",
  OWED: "পুরোনো মালিকদের পাওনা হিসেবে থাকবে",
  PAID: "পুরোনো মালিকদের দেওয়া হয়ে গেছে",
} as const;
