import { getServiceKey } from "../_shared/supabaseKeys.ts";
// Edge Function: ef_deposit_scan
// Purpose: Milestone 5 - Hourly scan for customer deposits on VALR
// Supports both subaccount and API model customers.
// Flow: Queries VALR balances → Activates customers when balance > 0 → Sends notification emails
// For API model: also detects ZAR deposits and writes to pending_zar_conversions.
// Deployed with: --no-verify-jwt (called by pg_cron hourly)

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.3";
import { resolveCustomerCredentials } from "../_shared/valrCredentials.ts";
import { signVALR } from "../_shared/valr.ts";
import { logAlert } from "../_shared/alerting.ts";
import { sendTemplateEmail } from "../_shared/sendTemplateEmail.ts";
import { customerStrategy, sthCbSignalState, sthCbStateCopy, templateKeyFor } from "../_shared/strategyEmail.ts";
import { requireOrgAdminAuto, unauthorizedResponse } from "../_shared/adminAuth.ts";

// Initialize Supabase client
const supabaseUrl = Deno.env.get("SUPABASE_URL") || Deno.env.get("SB_URL");
const supabaseKey = getServiceKey();
const orgId = Deno.env.get("ORG_ID");

if (!supabaseUrl || !supabaseKey || !orgId) {
  throw new Error("Missing required environment variables");
}

const supabase = createClient(supabaseUrl, supabaseKey);
const sbLthPvr = createClient(supabaseUrl, supabaseKey, { db: { schema: "lth_pvr" } });

// Query VALR balances using resolved credentials (supports both models)
async function getBalances(
  apiKey: string,
  apiSecret: string,
  subaccountId: string | null,
): Promise<any[]> {
  const timestamp = Date.now().toString();
  const method = "GET";
  const path = "/v1/account/balances";
  const signature = await signVALR(timestamp, method, path, "", apiSecret, subaccountId ?? "");

  const headers: Record<string, string> = {
    "X-VALR-API-KEY": apiKey,
    "X-VALR-SIGNATURE": signature,
    "X-VALR-TIMESTAMP": timestamp,
  };
  if (subaccountId) {
    headers["X-VALR-SUB-ACCOUNT-ID"] = subaccountId;
  }

  const response = await fetch(`https://api.valr.com${path}`, { method: "GET", headers });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`VALR API error: ${response.status} - ${errorText}`);
  }

  return await response.json();
}

// Query VALR transaction history for API-model customers to find ZAR→crypto conversions
// Returns conversion details (fee, ZAR amount, rate) mapped by credited asset
async function getConversionDetails(
  apiKey: string,
  apiSecret: string,
): Promise<Map<string, { zarAmount: number; fee: number; feeAsset: string; rate: number; txId: string; txType: string; eventAt: string; orderId: string }>> {
  const conversions = new Map();
  
  const timestamp = Date.now().toString();
  const method = "GET";
  const path = "/v1/account/transactionhistory?skip=0&limit=200";
  const signature = await signVALR(timestamp, method, path, "", apiSecret);
  
  const response = await fetch(`https://api.valr.com${path}`, {
    method: "GET",
    headers: {
      "X-VALR-API-KEY": apiKey,
      "X-VALR-SIGNATURE": signature,
      "X-VALR-TIMESTAMP": timestamp,
    },
  });
  
  if (!response.ok) {
    console.error(`Failed to fetch transaction history: ${response.status}`);
    return conversions;
  }
  
  const data = await response.json();
  const transactions = Array.isArray(data) ? data : data.transactions || [];
  
  // Find ZAR→crypto conversion transactions (SIMPLE_BUY, MARKET_BUY, LIMIT_BUY)
  for (const tx of transactions) {
    const txType = tx.transactionType?.type;
    if (!["SIMPLE_BUY", "MARKET_BUY", "LIMIT_BUY"].includes(txType)) continue;
    
    const debitCurrency = tx.debitCurrency;
    const creditCurrency = tx.creditCurrency;
    
    if (debitCurrency !== "ZAR" || !["BTC", "USDT"].includes(creditCurrency)) continue;
    
    const zarAmount = parseFloat(tx.debitValue || 0);
    const creditAmount = parseFloat(tx.creditValue || 0);
    const fee = parseFloat(tx.feeValue || 0);
    const feeAsset = tx.feeCurrency || creditCurrency;
    const rate = tx.additionalInfo?.costPerCoin || (zarAmount / (creditAmount + fee));
    const orderId = tx.additionalInfo?.orderId || "";
    
    // If multiple conversions for same asset, accumulate (take the largest one for now)
    const existing = conversions.get(creditCurrency);
    if (!existing || creditAmount > existing.creditAmount) {
      conversions.set(creditCurrency, {
        zarAmount,
        fee,
        feeAsset,
        rate,
        creditAmount,
        txId: tx.id,
        txType,
        eventAt: tx.eventAt,
        orderId,
      });
    }
  }
  
  return conversions;
}

Deno.serve(async (req) => {
  // CORS headers
  if (req.method === "OPTIONS") {
    return new Response(null, {
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "POST, OPTIONS",
        "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
      }
    });
  }
  // 2026-11-05 hardening: deployed --no-verify-jwt, so authorise every caller here (secret key or org admin).
  const __caller = await requireOrgAdminAuto(req);
  if (!__caller.ok) return unauthorizedResponse(__caller);


  const results = {
    scanned: 0,
    activated: 0,
    errors: 0,
    activated_customers: [] as any[],
  };

  try {
    console.log("Starting deposit scan...");

    // Get all customers with status='deposit'
    const { data: customers, error: customerError } = await supabase
      .from("customer_details")
      .select("customer_id, first_names, last_name, email, org_id")
      .eq("registration_status", "deposit");

    if (customerError) throw customerError;

    if (!customers || customers.length === 0) {
      console.log("No customers in 'deposit' status");
      return new Response(
        JSON.stringify({ 
          success: true, 
          message: "No customers awaiting deposits",
          ...results 
        }),
        { 
          status: 200, 
          headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" } 
        }
      );
    }

    console.log(`Found ${customers.length} customers in deposit status`);

    // Get exchange accounts for these customers via customer_strategies (consolidated table)
    const customerIds = customers.map(c => c.customer_id);
    const { data: strategies, error: strategyError } = await supabase
      .schema("public")
      .from("customer_strategies")
      .select("customer_id, customer_strategy_id, exchange_account_id")
      .in("customer_id", customerIds)
      .not("exchange_account_id", "is", null);

    if (strategyError) {
      console.error("Error loading customer strategies:", strategyError);
      throw strategyError;
    }

    // Get the actual exchange accounts (both subaccount and API model)
    const exchangeAccountIds = (strategies || []).map(s => s.exchange_account_id);
    const { data: accounts, error: accountError } = await supabase
      .from("exchange_accounts")
      .select("exchange_account_id, subaccount_id, label, status")
      .eq("exchange", "VALR")
      .neq("status", "key_invalid")   // own-key accounts whose VALR key returned 401 — flagged below, cleared when the key is re-stored
      .in("exchange_account_id", exchangeAccountIds);

    if (accountError) {
      console.error("Error loading exchange accounts:", accountError);
      throw accountError;
    }

    console.log(`Found ${accounts?.length || 0} VALR accounts to check`);

    // Check balances for each customer account (both subaccount and API model)
    for (const account of accounts || []) {
      results.scanned++;

      // Find the strategy and customer for this exchange account
      const strategy = strategies?.find(s => s.exchange_account_id === account.exchange_account_id);
      if (!strategy) continue;

      const customer = customers.find(c => c.customer_id === strategy.customer_id);
      if (!customer) continue;

      try {
        // Resolve credentials via vault (API / Finova omnibus) or env (subaccount model)
        const creds = await resolveCustomerCredentials(sbLthPvr, customer.customer_id);
        // Own-account models see their own isolated ZAR balance; subaccount-model
        // customers share the master account and are handled by the VALR tx sync.
        const ownsAccountBalances = creds.accountModel !== "subaccount";
        const modelLabel = ownsAccountBalances ? `${creds.accountModel}-model` : `subaccount ${creds.subaccountId}`;
        console.log(`Checking balances for customer ${customer.customer_id} (${modelLabel})`);

        const balances = await getBalances(creds.apiKey, creds.apiSecret, creds.subaccountId);

        // Check for tradeable balances (BTC or USDT > 0)
        const tradeableBalances = balances.filter((bal: any) => {
          const available = parseFloat(bal.available || "0");
          return available > 0 && ["BTC", "USDT"].includes(bal.currency);
        });

        // For API model: also check for ZAR deposits that need conversion
        const zarBalance = balances.find((bal: any) => {
          const available = parseFloat(bal.available || "0");
          return available > 0 && bal.currency === "ZAR";
        });
        if (zarBalance && ownsAccountBalances) {
          const zarAmount = parseFloat(zarBalance.available);
          console.log(`ZAR balance detected for ${creds.accountModel}-model customer ${customer.customer_id}: R${zarAmount.toFixed(2)}`);
          // Create a zar_deposit funding event — the DB trigger auto-creates pending_zar_conversions
          try {
            const zarIdempotencyKey = `ZAR_DEPOSIT_SCAN:${customer.customer_id}:${new Date().toISOString().split('T')[0]}`;
            const { error: zarFundingError } = await sbLthPvr
              .from("exchange_funding_events")
              .insert({
                org_id: customer.org_id,
                customer_id: customer.customer_id,
                exchange_account_id: account.exchange_account_id,
                kind: "zar_deposit",
                asset: "ZAR",
                amount: zarAmount,
                ext_ref: `zar_deposit_scan_${customer.customer_id}`,
                occurred_at: new Date().toISOString(),
                idempotency_key: zarIdempotencyKey,
              });
            if (zarFundingError && !zarFundingError.message.includes("duplicate key")) {
              console.error(`Error creating ZAR funding event for customer ${customer.customer_id}:`, zarFundingError);
            } else {
              console.log(`✓ Created ZAR funding event: R${zarAmount.toFixed(2)} (trigger will create pending conversion)`);
            }
          } catch (zarWriteError) {
            console.error(`Exception writing ZAR funding event for ${customer.customer_id}:`, zarWriteError);
          }
        }

        // Also count ZAR as a balance for activation purposes (customer deposited something)
        const hasBalance = tradeableBalances.length > 0 || (zarBalance && parseFloat(zarBalance.available) > 0);

        if (hasBalance) {
          console.log(`✓ Balance detected for customer ${customer.customer_id}`);

          // Update customer status to 'active'. `customer_status` is the legacy flag the Admin UI shows ("Active" /
          // "Inactive") and that several older functions filter on; ef_prospect_submit seeds it as "Inactive" and nothing
          // flipped it at activation (customer 65 showed Inactive after her first deposit, 2026-11-11).
          const { error: updateCustomerError } = await supabase
            .from("customer_details")
            .update({ registration_status: "active", customer_status: "Active" })
            .eq("customer_id", customer.customer_id);

          if (updateCustomerError) {
            console.error(`Error updating customer ${customer.customer_id}:`, updateCustomerError);
            results.errors++;
            continue;
          }

          // Update customer_strategies status to 'active' and enable trading (consolidated table)
          const { error: updateStrategyError } = await supabase
            .schema("public")
            .from("customer_strategies")
            .update({ 
              status: "active",
              live_enabled: true,
              effective_from: new Date().toISOString().split('T')[0] // Today's date (YYYY-MM-DD)
            })
            .eq("customer_id", customer.customer_id);

          if (updateStrategyError) {
            console.error(`Error updating customer_strategies for ${customer.customer_id}:`, updateStrategyError);
          } else {
            console.log(`✓ Updated customer_strategies: status=active, live_enabled=true for customer ${customer.customer_id}`);
          }

          // Set trade_start_date (date first strategy becomes active)
          const { error: tradeStartDateError } = await supabase
            .from("customer_details")
            .update({ trade_start_date: new Date().toISOString().split('T')[0] })
            .eq("customer_id", customer.customer_id)
            .is("trade_start_date", null); // Only set if not already set

          if (tradeStartDateError) {
            console.error(`Error setting trade_start_date for ${customer.customer_id}:`, tradeStartDateError);
          } else {
            console.log(`✓ Set trade_start_date for customer ${customer.customer_id}`);
          }

          // Send admin notification email
          const adminEmail = Deno.env.get("ADMIN_EMAIL") || "admin@bitwealth.co.za";
          try {
            const adminSent = await sendTemplateEmail({
              template_key: "funds_deposited_admin_notification",
              to_email: adminEmail,
              data: {
                first_name: customer.first_names,
                last_name: customer.last_name,
                customer_id: customer.customer_id,
                email: customer.email,
                balances: balances
                  .filter((b: any) => parseFloat(b.available || "0") > 0)
                  .map((b: any) => `${b.currency}: ${b.available}`)
                  .join(", "),
              },
            });
            if (!adminSent.ok) {
              await logAlert(sbLthPvr, "ef_deposit_scan", "error",
                `Admin activation-deposit email failed for customer ${customer.customer_id}: HTTP ${adminSent.status}`,
                { customer_id: customer.customer_id, status: adminSent.status, error: adminSent.error });
            }
          } catch (emailError) {
            console.error(`Error sending admin email to ${adminEmail}:`, emailError);
          }

          // Send customer welcome email with deposit confirmation
          try {
            const websiteUrl = Deno.env.get("WEBSITE_URL") || supabaseUrl;
            
            // Find the primary deposit asset and amount (largest balance)
            const primaryBalance = balances
              .filter((b: any) => parseFloat(b.available || "0") > 0)
              .sort((a: any, b: any) => parseFloat(b.available) - parseFloat(a.available))[0];
            
            const depositAsset = primaryBalance?.currency || "USDT";
            const depositAmount = primaryBalance?.available || "0";
            const depositDate = new Date().toLocaleDateString("en-ZA", { 
              year: "numeric", 
              month: "long", 
              day: "numeric" 
            });
            
            // Strategy-specific template (STH CB clients get the all-in/all-out wording + current strategy state).
            const strat = await customerStrategy(supabase, customer.customer_id).catch(() => null);
            const stateData: Record<string, string> = {};
            if (strat?.code === "STH_CB") {
              const sig = await sthCbSignalState(supabase, customer.org_id ?? orgId, strat.configKey).catch(() => ({ date: null, inMarket: false, targetAlloc: 0, rule: "Hold" }));
              const copy = sthCbStateCopy(sig, strat.joinPolicy, "welcome");
              stateData.strategy_state_headline = copy.headline;
              stateData.strategy_state_detail = copy.detail;
            }

            const custSent = await sendTemplateEmail({
              template_key: templateKeyFor("registration_complete_welcome", strat?.code),
              to_email: customer.email,
              data: {
                first_name: customer.first_names,
                amount: depositAmount,
                asset: depositAsset,
                deposit_date: depositDate,
                portal_url: `${websiteUrl}/customer-portal.html`,
                website_url: websiteUrl,
                ...stateData,
              },
            });

            if (!custSent.ok) {
              console.error(`Customer welcome email failed: HTTP ${custSent.status} ${custSent.error}`);
              await logAlert(sbLthPvr, "ef_deposit_scan", "error",
                `Customer welcome email failed for customer ${customer.customer_id}: HTTP ${custSent.status}`,
                { customer_id: customer.customer_id, email: customer.email, status: custSent.status, body: (custSent.error ?? "").slice(0, 500) });
            }
          } catch (emailError) {
            console.error("Error sending customer email:", emailError);
            try {
              await logAlert(sbLthPvr, "ef_deposit_scan", "error",
                `Customer welcome email threw for customer ${customer.customer_id}: ${(emailError as Error)?.message ?? String(emailError)}`,
                { customer_id: customer.customer_id, email: customer.email });
            } catch (_) { /* alerting failure is non-fatal */ }
          }

          // SELF-CONTAINED ACCOUNTING: Create funding events + ledger entries immediately
          // This ensures customer has complete accounting records at activation time
          console.log(`Creating funding events for customer ${customer.customer_id}...`);
          
          // For API-model customers, query VALR transaction history to find ZAR→crypto conversions
          // This captures exchange fees, ZAR amounts, and conversion rates
          let conversionDetails = new Map();
          if (ownsAccountBalances) {
            try {
              conversionDetails = await getConversionDetails(creds.apiKey, creds.apiSecret);
              if (conversionDetails.size > 0) {
                console.log(`✓ Found ${conversionDetails.size} ZAR conversion(s) for API-model customer ${customer.customer_id}`);
                for (const [asset, details] of conversionDetails) {
                  console.log(`  ${asset}: R${details.zarAmount.toFixed(2)} → ${details.creditAmount} ${asset}, fee: ${details.fee} ${details.feeAsset}, rate: ${details.rate}`);
                }
              }
            } catch (convErr) {
              console.error(`Error fetching conversion details for customer ${customer.customer_id}:`, convErr);
              // Non-fatal: continue without enrichment
            }
          }

          // Create exchange_funding_event for each non-zero balance
          for (const bal of balances) {
            const available = parseFloat(bal.available || "0");
            if (available <= 0) continue;

            const asset = bal.currency;
            if (!["BTC", "USDT"].includes(asset)) continue;

            // Check if we have ZAR conversion details for this asset (API-model)
            const conversion = conversionDetails.get(asset);
            
            // Use VALR tx ID for idempotency if available (prevents duplicate in ef_sync_valr_transactions)
            const idempotencyKey = conversion?.txId
              ? `VALR_TX_${conversion.txId}`
              : `ACTIVATION:${customer.customer_id}:${asset}:${new Date().toISOString()}`;
            
            // Build metadata with conversion details if available
            const metadata = conversion ? {
              valr_transaction_type: conversion.txType,
              valr_order_id: conversion.orderId,
              zar_amount: conversion.zarAmount,
              conversion_rate: conversion.rate,
              exchange_fee: conversion.fee,
              exchange_fee_asset: conversion.feeAsset,
              conversion_date: conversion.eventAt,
              source: "ef_deposit_scan_api_enrichment",
            } : {};
            
            try {
              const { error: fundingError } = await supabase.schema("lth_pvr")
                .from("exchange_funding_events")
                .insert({
                  org_id: customer.org_id,
                  customer_id: customer.customer_id,
                  exchange_account_id: account.exchange_account_id,
                  kind: "deposit",
                  asset: asset,
                  amount: available,
                  ext_ref: conversion?.txId || `initial_deposit_${customer.customer_id}_${asset}`,
                  occurred_at: new Date().toISOString(),
                  idempotency_key: idempotencyKey,
                  metadata: metadata,
                });

              if (fundingError) {
                // Ignore duplicate key errors (already processed)
                if (!fundingError.message.includes("duplicate key")) {
                  console.error(`Error creating funding event for ${customer.customer_id}:`, fundingError);
                }
              } else {
                const convInfo = conversion ? ` (from R${conversion.zarAmount.toFixed(2)}, fee: ${conversion.fee.toFixed(2)} ${conversion.feeAsset})` : "";
                console.log(`✓ Created funding event: ${asset} ${available}${convInfo}`);
              }
            } catch (fundingCreateError) {
              console.error(`Exception creating funding event for ${customer.customer_id}:`, fundingCreateError);
            }
          }

          // Call ef_post_ledger_and_balances to create ledger lines and balances_daily
          console.log(`Posting ledger and balances for customer ${customer.customer_id}...`);
          try {
            const ledgerResponse = await fetch(`${supabaseUrl}/functions/v1/ef_post_ledger_and_balances`, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Authorization": req.headers.get("authorization") || "",
              },
              body: JSON.stringify({
                from_date: new Date().toISOString().split('T')[0],
                to_date: new Date().toISOString().split('T')[0],
              }),
            });

            if (ledgerResponse.ok) {
              const ledgerResult = await ledgerResponse.json();
              console.log(`✓ Ledger posted:`, ledgerResult);
            } else {
              console.error(`Error posting ledger for ${customer.customer_id}:`, await ledgerResponse.text());
            }
          } catch (ledgerError) {
            console.error(`Exception posting ledger for ${customer.customer_id}:`, ledgerError);
          }

          results.activated++;
          results.activated_customers.push({
            customer_id: customer.customer_id,
            name: `${customer.first_names} ${customer.last_name}`,
            email: customer.email,
          });
        } else {
          console.log(`No balance yet for customer ${customer.customer_id}`);
        }
      } catch (balanceError) {
        console.error(`Error checking balance for customer ${customer.customer_id}:`, balanceError);
        const msg = balanceError instanceof Error ? balanceError.message : String(balanceError);
        // An own-key (API-model) customer whose VALR key is rejected (401 / code -93) will fail on every scan until
        // they supply a new key: flag the account once instead of raising an error every 30 minutes (customer 56,
        // 160 alerts in a week). The flag is cleared by the trg_exchange_accounts_key_restored trigger when a new key
        // is stored via lth_pvr.store_customer_valr_api_keys.
        const unauthorized = /\b401\b|Unauthorized|"code":\s*-93/i.test(msg);
        if (unauthorized && account.subaccount_id == null) {
          await supabase.from("exchange_accounts")
            .update({ status: "key_invalid", notes: `VALR key rejected (401) by ef_deposit_scan at ${new Date().toISOString()}` })
            .eq("exchange_account_id", account.exchange_account_id);
          await logAlert(sbLthPvr, "ef_deposit_scan", "warn",
            `Customer ${customer.customer_id} (${customer.first_names} ${customer.last_name}): VALR API key rejected (401) — exchange account flagged key_invalid; deposit scanning paused until the client supplies a new key (Admin UI → Edit Client → API keys).`,
            { customer_id: customer.customer_id, exchange_account_id: account.exchange_account_id, email: customer.email },
            customer.org_id, customer.customer_id);
        } else {
          await logAlert(sbLthPvr, "ef_deposit_scan", "error",
            `Balance check failed for customer ${customer.customer_id}: ${msg}`,
            { customer_id: customer.customer_id, exchange_account_id: account.exchange_account_id },
            customer.org_id, customer.customer_id);
        }
        results.errors++;
      }
    }

    console.log(`Deposit scan complete: ${results.activated} activated, ${results.errors} errors`);

    return new Response(
      JSON.stringify({
        success: true,
        message: `Scanned ${results.scanned} accounts, activated ${results.activated} customers`,
        ...results,
      }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
        },
      }
    );
  } catch (error) {
    console.error("Error in ef_deposit_scan:", error);
    return new Response(
      JSON.stringify({ 
        error: error.message,
        ...results 
      }),
      {
        status: 500,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*",
        },
      }
    );
  }
});
