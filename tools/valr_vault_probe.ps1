# tools/valr_vault_probe.ps1 — read-only VALR calls for ONE customer, signed server-side by lth_pvr.valr_sign (Vault keys).
# Run under the secrets wrapper so SB_SECRET_KEY is present:
#   .\tools\with-secrets.ps1 pwsh -NoProfile -File tools\valr_vault_probe.ps1 -CustomerId 999 -Action balances
# Actions: balances | open | history [-Skip n -Limit n] | tx [-Skip n -Limit n] | raw -Path /v1/...
param(
  [Parameter(Mandatory = $true)] [long] $CustomerId,
  [string] $Action = 'balances',
  [string] $Path = '',
  [int] $Skip = 0,
  [int] $Limit = 100
)
$ErrorActionPreference = 'Stop'
$sbUrl = 'https://wqnmxpooabmedvtackji.supabase.co'
$key = $env:SB_SECRET_KEY; if (-not $key) { $key = $env:SUPABASE_SECRET_KEY }; if (-not $key) { $key = $env:SUPABASE_SERVICE_ROLE_KEY }
if (-not $key) { throw 'No Supabase secret key in environment — run via tools\with-secrets.ps1' }

function Invoke-Valr([string] $verb, [string] $p) {
  $sig = Invoke-RestMethod -Method Post -Uri "$sbUrl/rest/v1/rpc/valr_sign" -UserAgent 'bitwealth-ops-probe/1.0' `
    -Headers @{ apikey = $key; Authorization = "Bearer $key"; 'Content-Type' = 'application/json'; 'Content-Profile' = 'lth_pvr'; Accept = 'application/json' } `
    -Body (@{ p_customer_id = $CustomerId; p_verb = $verb; p_path = $p; p_body = ''; p_scope = 'trade' } | ConvertTo-Json -Compress)
  $s = $sig | Select-Object -First 1
  $hdr = @{ 'X-VALR-API-KEY' = $s.api_key; 'X-VALR-SIGNATURE' = $s.signature; 'X-VALR-TIMESTAMP' = $s.ts }
  if ($s.subaccount_id) { $hdr['X-VALR-SUB-ACCOUNT-ID'] = $s.subaccount_id }
  Invoke-RestMethod -Method $verb -Uri "https://api.valr.com$p" -Headers $hdr
}

switch ($Action) {
  'balances' { Invoke-Valr GET '/v1/account/balances' | Where-Object { [double]$_.total -gt 0 } | Select-Object currency, available, reserved, total | Format-Table -AutoSize }
  'open'     { Invoke-Valr GET '/v1/orders/open' | Select-Object orderId, side, type, currencyPair, price, originalQuantity, remainingQuantity, status, createdAt | Format-Table -AutoSize }
  'history'  { Invoke-Valr GET "/v1/orders/history?skip=$Skip&limit=$Limit" | Select-Object orderId, side, orderType, currencyPair, averagePrice, originalQuantity, remainingQuantity, total, totalFee, feeCurrency, orderStatusType, orderCreatedAt, orderUpdatedAt | Format-Table -AutoSize }
  'tx'       { Invoke-Valr GET "/v1/account/transactionhistory?skip=$Skip&limit=$Limit" | Select-Object eventAt, transactionType, debitCurrency, debitValue, creditCurrency, creditValue, feeCurrency, feeValue, @{n='orderId';e={$_.additionalInfo.orderId}} | Format-Table -AutoSize }
  'raw'      { Invoke-Valr GET $Path | ConvertTo-Json -Depth 6 -Compress }
}
