---
name: Revenue Cutoff Testing
description: Perform balance-sheet-date revenue cutoff sampling (T-N to T+N days) comparing invoice, shipment, acceptance, and posting dates to detect premature or deferred recognition.
---

# Revenue Cutoff Testing (收入确认截止性抽样检查)

Verify that revenue transactions around the balance sheet date (`资产负债表日`, e.g., `YYYY-12-31`) are recorded in the correct accounting period.

## 1. Locate Cutoff Tables & Date Fields
Use `search_tables` and `describe_tables` to inspect revenue ledgers, sales invoices, delivery/shipping logs, or customer acceptance records. Identify:
- Accounting posting date (`记账日期` / `凭证日期`)
- Document / shipment / acceptance date (`出库日期` / `发货日期` / `签收日期` / `开票日期`)
- Revenue amount (`不含税金额` / `贷方金额`), customer name (`客户名称`), document/voucher number (`凭证号` / `单据号`)

## 2. Cutoff Window Extraction (T-N 至 T+N)
Define the cutoff window around balance sheet date `T` (default: `T - 15 days` to `T + 15 days`, or user-specified window):
1. **Cross-Period Mismatches (跨期异常)**:
   - Posted on or before `T`, but shipment/acceptance date is strictly after `T` → **Premature revenue recognition risk (提前确认收入)**.
   - Shipped/accepted on or before `T`, but posted strictly after `T` → **Deferred revenue recognition risk (推迟确认收入)**.
2. **Post-Period Credit Notes & Returns (期后大额冲回/退货)**:
   - Negative revenue entries or sales returns recorded within `T + 1` to `T + 30` days, especially matching large customers billed in `T - 15` to `T`.
3. **Top-N Cutoff Sample Selection (截止性抽样清单)**:
   - Select top N largest revenue entries in `[T - 7, T]` and `[T + 1, T + 7]` ordered by amount descending for vouching to shipping & acceptance documents.

## 3. Audit Conclusion Format
Provide:
- Cutoff window summary (before-T vs after-T transaction count and total revenue).
- Exact list of cross-period exceptions and post-period reversals with amounts and date deltas.
- Ready-to-export sampling table SQL for the auditor's cutoff workpaper.
