// Run with: deno test supabase/functions/_shared/usdpc_price.test.ts
import { assertEquals } from "https://deno.land/std@0.208.0/testing/asserts.ts";
import { usdpcObservation, usdpcValuation } from "./usdpc_price.ts";

Deno.test("observation: tight two-sided quote → mid; one-sided or wide quote → last trade", () => {
  assertEquals(usdpcObservation({ bid: 1.20657, ask: 1.21263, last: 1.1855 }), { price: 1.2096, basis: "mid" });
  assertEquals(usdpcObservation({ bid: 0, ask: 1.21263, last: 1.1855 }), { price: 1.1855, basis: "last" });
  assertEquals(usdpcObservation({ bid: 1.08831, ask: 1.21263, last: 1.19875 }), { price: 1.19875, basis: "last" });   // 10 % wide
  assertEquals(usdpcObservation({ bid: 0, ask: 0, last: 0 }), null);
});

Deno.test("valuation: the 8 Dec print (our own sells) does not move the price; a lasting move does within 4 days", () => {
  // newest first: 8 Dec 1.1855, then 7/6/5 Dec 1.19875, 4 Dec 1.21121, 3/2 Dec 1.20423
  assertEquals(usdpcValuation([1.1855, 1.19875, 1.19875, 1.19875, 1.21121, 1.20423, 1.20423]), 1.19875);
  const before = [1.2, 1.2, 1.2, 1.2, 1.2, 1.2, 1.2];
  assertEquals(usdpcValuation([1.1, 1.1, 1.1, ...before]), 1.2);
  assertEquals(usdpcValuation([1.1, 1.1, 1.1, 1.1, ...before]), 1.1);
  assertEquals(usdpcValuation([]), null);
});
